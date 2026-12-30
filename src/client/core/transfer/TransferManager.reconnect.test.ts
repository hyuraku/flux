import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SIGNALING_RECONNECT_TIMEOUT_MS, TransferManager } from './TransferManager';

// SignalingClient / WebRTCConnection のハンドラを捕捉して、
// シグナリング断や WebRTC 接続をテストから起こせるようにする
const mocks = vi.hoisted(() => {
  type EventHandler = (event: { type: string; data?: unknown }) => void;

  const signalingHandlers = new Map<string, EventHandler>();
  const webrtcHandlers = new Map<string, EventHandler>();

  const signalingClient = {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    generateCode: vi.fn(),
    joinRoom: vi.fn(),
    sendOffer: vi.fn(),
    sendAnswer: vi.fn(),
    sendIceCandidate: vi.fn(),
    on: vi.fn((event: string, handler: EventHandler) => {
      signalingHandlers.set(event, handler);
      return () => signalingHandlers.delete(event);
    }),
    isConnected: true,
  };

  const webrtcConnection = {
    create: vi.fn(),
    signal: vi.fn(),
    send: vi.fn(),
    sendJSON: vi.fn(),
    sendWithBackpressure: vi.fn().mockResolvedValue(undefined),
    waitForBufferedAmountLow: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn(),
    on: vi.fn((event: string, handler: EventHandler) => {
      webrtcHandlers.set(event, handler);
      return () => webrtcHandlers.delete(event);
    }),
    isConnected: false,
  };

  return { signalingHandlers, webrtcHandlers, signalingClient, webrtcConnection };
});

vi.mock('../connection/SignalingClient', () => ({
  SignalingClient: vi.fn(function () { return mocks.signalingClient; }),
}));

vi.mock('../connection/WebRTCConnection', () => ({
  WebRTCConnection: vi.fn(function () { return mocks.webrtcConnection; }),
}));

vi.mock('./CompressionService', () => {
  const CompressionServiceMock = vi.fn(function () {
    return {
      shouldCompress: () => false,
      compress: (data: Uint8Array) => Promise.resolve(data),
      decompress: (data: Uint8Array) => Promise.resolve(data),
    };
  });
  (CompressionServiceMock as unknown as { isSupported: () => boolean }).isSupported = () => true;
  return { CompressionService: CompressionServiceMock };
});

function fireSignaling(event: string, data?: unknown): void {
  const handler = mocks.signalingHandlers.get(event);
  if (!handler) throw new Error(`${event} ハンドラが登録されていません`);
  handler({ type: event, data });
}

function fireWebRTC(event: string, data?: unknown): void {
  const handler = mocks.webrtcHandlers.get(event);
  if (!handler) throw new Error(`${event} ハンドラが登録されていません`);
  handler({ type: event, data });
}

describe('TransferManager の初期化失敗とシグナリング断', () => {
  let manager: TransferManager;
  let errorEvents: { message?: string }[];
  let statusChanges: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.signalingHandlers.clear();
    mocks.webrtcHandlers.clear();
    mocks.signalingClient.connect.mockResolvedValue(undefined);

    manager = new TransferManager();
    errorEvents = [];
    statusChanges = [];
    manager.on('error', (event) => errorEvents.push(event.data as { message?: string }));
    manager.on('status_change', (event) =>
      statusChanges.push((event.data as { status: string }).status)
    );
  });

  afterEach(() => {
    manager.cleanup();
  });

  describe('初期化失敗', () => {
    it('受信側: connect が失敗したら error を発火して再スローする', async () => {
      mocks.signalingClient.connect.mockRejectedValueOnce(
        new Error('Could not connect to the signaling server')
      );

      await expect(manager.initializeAsReceiver()).rejects.toThrow(
        'Could not connect to the signaling server'
      );

      expect(manager.currentStatus).toBe('error');
      expect(errorEvents).toEqual([{ message: 'Could not connect to the signaling server' }]);
      expect(statusChanges).toEqual(['connecting', 'error']);
    });

    it('送信側: connect が失敗したら error を発火して再スローする', async () => {
      mocks.signalingClient.connect.mockRejectedValueOnce(new Error('offline'));
      const files = [new File(['abc'], 'a.txt')];

      await expect(manager.initializeAsSender('123456', files)).rejects.toThrow('offline');

      expect(manager.currentStatus).toBe('error');
      expect(errorEvents).toEqual([{ message: 'offline' }]);
    });

    it('初期化失敗時に中途半端な接続を後始末する', async () => {
      mocks.signalingClient.connect.mockRejectedValueOnce(new Error('offline'));

      await expect(manager.initializeAsReceiver()).rejects.toThrow();

      expect(mocks.signalingClient.disconnect).toHaveBeenCalled();
      expect(mocks.webrtcConnection.destroy).toHaveBeenCalled();
    });
  });

  describe('相手を待っている受信側のシグナリング断', () => {
    beforeEach(async () => {
      vi.useFakeTimers();
      await manager.initializeAsReceiver();
      expect(manager.currentStatus).toBe('waiting');
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('再接続したら同じ部屋に登録し直して待機に戻る', () => {
      fireSignaling('disconnected');
      expect(manager.currentStatus).toBe('connecting');

      fireSignaling('reconnected');
      expect(mocks.signalingClient.generateCode).toHaveBeenCalledTimes(2);
      expect(manager.currentStatus).toBe('waiting');

      vi.advanceTimersByTime(SIGNALING_RECONNECT_TIMEOUT_MS * 2);
      expect(manager.currentStatus).toBe('waiting');
      expect(errorEvents).toHaveLength(0);
    });

    it('再接続できないまま期限が過ぎたら失敗にする（期限は最初の切断から数える）', () => {
      fireSignaling('disconnected');
      vi.advanceTimersByTime(SIGNALING_RECONNECT_TIMEOUT_MS - 1);
      // 再試行に失敗するたびに error と disconnected が届く
      fireSignaling('error', { message: 'Connection error' });
      fireSignaling('disconnected');
      expect(manager.currentStatus).toBe('connecting');

      vi.advanceTimersByTime(1);
      expect(manager.currentStatus).toBe('error');
      expect(errorEvents).toHaveLength(1);
      expect(errorEvents[0].message).toContain('signaling server');
      expect(mocks.signalingClient.disconnect).toHaveBeenCalled();
    });

    it('サーバーが返したエラーは待たずに失敗にする', () => {
      fireSignaling('error', { type: 'error', code: 'ROOM_FULL', message: 'room is full' });

      expect(manager.currentStatus).toBe('error');
      expect(errorEvents).toEqual([{ message: 'room is full' }]);
    });

    it('再接続待ちの間に cancel したら期限のタイマーも残らない', () => {
      fireSignaling('disconnected');
      manager.cancel();

      expect(vi.getTimerCount()).toBe(0);
      expect(manager.currentStatus).toBe('cancelled');
    });
  });

  it('送信側は相手が決まる前でも、シグナリング断を失敗にする', async () => {
    await manager.initializeAsSender('123456', [new File(['abc'], 'a.txt')]);
    fireSignaling('disconnected');

    expect(manager.currentStatus).toBe('error');
    expect(mocks.signalingClient.joinRoom).toHaveBeenCalledTimes(1);
  });

  describe('相手が決まった後、データチャネルが開く前のシグナリング断', () => {
    beforeEach(async () => {
      await manager.initializeAsReceiver();
      fireSignaling('peer_joined', { role: 'sender', peerId: 'peer-1' });
    });

    it('disconnected は転送失敗として表に出す', () => {
      fireSignaling('disconnected');

      expect(manager.currentStatus).toBe('error');
      expect(errorEvents).toHaveLength(1);
      expect(errorEvents[0].message).toContain('signaling server');
    });

    it('サーバからの PEER_DISCONNECTED も転送失敗として扱う', () => {
      fireSignaling('error', {
        type: 'error',
        code: 'PEER_DISCONNECTED',
        message: 'sender has disconnected',
      });

      expect(manager.currentStatus).toBe('error');
      expect(errorEvents).toEqual([{ message: 'sender has disconnected' }]);
    });

    it('error は 1 度だけ発火する', () => {
      fireSignaling('disconnected');
      fireSignaling('disconnected');
      fireSignaling('error', { message: 'boom' });

      expect(errorEvents).toHaveLength(1);
    });
  });

  describe('データチャネルが開いた後のシグナリング断', () => {
    beforeEach(async () => {
      await manager.initializeAsReceiver();
      fireSignaling('peer_joined', { role: 'sender', peerId: 'peer-1' });
      fireWebRTC('connected');
      expect(manager.currentStatus).toBe('transferring');
    });

    it('disconnected は転送を止めない', () => {
      fireSignaling('disconnected');

      expect(manager.currentStatus).toBe('transferring');
      expect(errorEvents).toHaveLength(0);
    });

    it('PEER_DISCONNECTED は無視する（相手のシグナリングが落ちただけ）', () => {
      fireSignaling('error', {
        type: 'error',
        code: 'PEER_DISCONNECTED',
        message: 'sender has disconnected',
      });

      expect(manager.currentStatus).toBe('transferring');
      expect(errorEvents).toHaveLength(0);
    });

    it('reconnected では再登録もリセットもしない', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      fireSignaling('reconnected');

      expect(mocks.signalingClient.generateCode).toHaveBeenCalledTimes(1);
      expect(mocks.signalingClient.joinRoom).not.toHaveBeenCalled();
      expect(manager.currentStatus).toBe('transferring');
      warn.mockRestore();
    });

    it('転送の成否は WebRTC 側の切断で決まる', () => {
      fireWebRTC('disconnected');

      expect(manager.currentStatus).toBe('error');
      expect(errorEvents).toEqual([{ message: 'Connection lost' }]);
    });
  });

  describe('失敗したら部屋から抜ける', () => {
    beforeEach(async () => {
      await manager.initializeAsReceiver();
      fireSignaling('peer_joined', { role: 'sender', peerId: 'peer-1' });
      fireWebRTC('connected');
      expect(mocks.signalingClient.disconnect).not.toHaveBeenCalled();
    });

    it.each(['disconnected', 'error'])('WebRTC の %s でシグナリングを閉じる', (event) => {
      fireWebRTC(event, new Error('ICE connection failed'));

      expect(manager.currentStatus).toBe('error');
      expect(mocks.signalingClient.disconnect).toHaveBeenCalledTimes(1);
    });

    it('データチャネルは閉じない（受信側の transfer_error を送り切るため）', () => {
      fireWebRTC('disconnected');

      expect(mocks.webrtcConnection.destroy).not.toHaveBeenCalled();
    });
  });

  describe('connected の重複', () => {
    it('受信側: 能力通知は 1 度だけ送る', async () => {
      await manager.initializeAsReceiver();
      fireSignaling('peer_joined', { role: 'sender', peerId: 'peer-1' });

      fireWebRTC('connected');
      fireWebRTC('connected');
      fireWebRTC('connected');

      const capabilityMessages = mocks.webrtcConnection.sendJSON.mock.calls.filter(
        (call: unknown[]) => (call[0] as { type: string }).type === 'receiver_capabilities'
      );
      expect(capabilityMessages).toHaveLength(1);
    });

    it('送信側: startSending は 1 度しか走らない', async () => {
      await manager.initializeAsSender('123456', [new File(['abc'], 'a.txt')]);
      fireSignaling('webrtc_offer', {
        fromPeerId: 'peer-1',
        sdp: JSON.stringify({ type: 'offer' }),
      });

      fireWebRTC('connected');
      fireWebRTC('connected');

      const transferringChanges = statusChanges.filter(status => status === 'transferring');
      expect(transferringChanges).toHaveLength(1);
    });
  });
});
