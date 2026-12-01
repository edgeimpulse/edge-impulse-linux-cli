import assert from 'node:assert';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { GStreamer } from '../library/sensors/gstreamer';
import { waitFor } from './helpers/mock-agent';

type FrameNotification = (eventType: string, filename: string) => Promise<void>;

/** Exercises the camera watcher across processed, busy and rate-limited frames without camera hardware. */
describe('GStreamer frame retention', () => {
    const originalWatch = fs.watch;
    const originalSpawn = childProcess.spawn;
    const originalReadFile = fs.promises.readFile;
    const originalUnlink = fs.promises.unlink;
    let camera: GStreamer;
    let notify: FrameNotification;
    let startCamera: (intervalMs: number) => Promise<void>;
    let readCount: number;
    let unlinkCount: number;
    let snapshotCount: number;

    beforeEach(() => {
        readCount = 0;
        unlinkCount = 0;
        snapshotCount = 0;
        const watchers: FrameNotification[] = [];
        fs.watch = ((_directory: fs.PathLike, listener: FrameNotification) => {
            watchers.push(listener);
            const watcher = new EventEmitter() as fs.FSWatcher;
            watcher.close = () => { watcher.emit('close'); };
            return watcher;
        }) as typeof fs.watch;
        childProcess.spawn = (() => {
            const child = new childProcess.ChildProcess();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.kill = () => {
                setImmediate(() => child.emit('close', 0));
                return true;
            };
            return child;
        }) as typeof childProcess.spawn;
        fs.promises.readFile = (async (filename: fs.PathLike) => {
            readCount++;
            return Buffer.from(String(filename));
        }) as typeof fs.promises.readFile;
        fs.promises.unlink = async () => { unlinkCount++; };

        camera = new GStreamer(false, {
            dontRunCleanupLoop: true,
            // A streaming source waits indefinitely for its first file, avoiding a real startup timer.
            customGstSource: 'tcpserversrc host=localhost port=5050',
        });
        camera.getAllDevices = () => Promise.resolve([{
            name: 'test-camera',
            id: '/dev/video0',
            videoSource: 'v4l2src',
            caps: [{ width: 640, height: 480, framerate: 30, type: 'video/x-raw' }],
        }]);
        camera.getGstreamerLaunchCommand = () => Promise.resolve({ command: 'test-gstreamer', pipeline: '' });
        camera.on('snapshot', () => snapshotCount++);

        startCamera = async (intervalMs) => {
            const starting = camera.start({ device: 'test-camera', intervalMs });
            await waitFor(() => watchers.length === 2);
            // Retain the watcher's actual callback so tests exercise its asynchronous frame handling.
            notify = watchers[0];
            await watchers[1]('rename', 'first-file');
            await starting;
        };
    });

    afterEach(async () => {
        try {
            await camera.stop();
        }
        finally {
            fs.watch = originalWatch;
            childProcess.spawn = originalSpawn;
            fs.promises.readFile = originalReadFile;
            fs.promises.unlink = originalUnlink;
        }
    });

    it('bounds processed frame history while ignoring creation and deletion duplicates', async () => {
        await startCamera(0);
        for (let index = 0; index < 5_000; index++) {
            const filename = `resized${index.toString().padStart(5, '0')}.jpg`;
            await notify('rename', filename);
            // fs.watch reports another rename when the frame is unlinked.
            await notify('rename', filename);
        }

        assert.strictEqual(readCount, 5_000);
        assert.strictEqual(snapshotCount, 5_000);
        // Processed frames clean up the JPEG and both possible companion paths.
        assert.strictEqual(unlinkCount, 15_000);
        assertBoundedFrameHistory(camera);
    });

    it('bounds discarded frame history while a previous frame is still loading', async () => {
        await startCamera(0);
        const readFile = fs.promises.readFile;
        let releaseFrame: (buffer: Buffer) => void = () => { throw new Error('Frame read has not started'); };
        fs.promises.readFile = ((_filename: fs.PathLike) => {
            readCount++;
            return new Promise<Buffer>(resolve => { releaseFrame = resolve; });
        }) as typeof fs.promises.readFile;
        const firstFrame = notify('rename', 'resized00000.jpg');
        await waitFor(() => readCount === 1);
        try {
            for (let index = 1; index <= 5_000; index++) {
                const filename = `resized${index.toString().padStart(5, '0')}.jpg`;
                await notify('rename', filename);
                await notify('rename', filename);
            }
            assert.strictEqual(readCount, 1);
            assert.strictEqual(snapshotCount, 0);
            assert.strictEqual(unlinkCount, 5_000);
            assertBoundedFrameHistory(camera);
        }
        finally {
            releaseFrame(Buffer.from('first-frame'));
            await firstFrame;
            fs.promises.readFile = readFile;
        }
        await notify('rename', 'resized05001.jpg');
        assert.strictEqual(snapshotCount, 2);
    });

    it('bounds discarded frame history when the capture interval has not elapsed', async () => {
        await startCamera(60_000);
        for (let index = 0; index <= 5_000; index++) {
            const filename = `resized${index.toString().padStart(5, '0')}.jpg`;
            await notify('rename', filename);
            await notify('rename', filename);
        }

        assert.strictEqual(readCount, 1);
        assert.strictEqual(snapshotCount, 1);
        assert.strictEqual(unlinkCount, 5_003);
        assertBoundedFrameHistory(camera);
    });
});

/** The retained history must stop growing even as the watcher observes thousands of unique files. */
function assertBoundedFrameHistory(camera: GStreamer) {
    const history = (camera as unknown as { _handledFiles: Set<string> })._handledFiles;
    assert(history.size <= 1_000, `Retained ${history.size} frame filenames`);
}
