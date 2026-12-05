// Captures system audio (WASAPI loopback) and optionally a microphone, and writes one continuous
// 48 kHz stereo s16le stream into a named pipe that FFmpeg reads.
//
//   audio-helper --list-devices
//   audio-helper --self-test
//   audio-helper --tone=ok|fail          plays a short notification sound and exits; opens no window
//   audio-helper --pipe=\\.\pipe\NAME --t0-us=UNIXMICROS --parent=PID --system=on|off --mic=off|default|ID
//
// stdout: one JSON object per line. stdin: "quit". Also exits when stdin closes, the parent process
// ends or the pipe breaks.
#include "common.h"
#include "timeline.h"
#include <deque>
#include <math.h>
#include <mmsystem.h>
#include <stdlib.h>

// How far behind real time the stream runs, to give devices time to deliver.
static const int64_t LATENCY = RATE * 70 / 1000;
static const size_t MAX_QUEUED_FRAMES = (size_t)RATE * 10;

static CRITICAL_SECTION outputLock;
static CRITICAL_SECTION queueLock;
static HANDLE quitEvent;
static HANDLE queueEvent;
static std::deque<std::vector<int16_t> > queue_;
static size_t queuedFrames = 0;
static volatile LONG64 writtenFrames = 0;
static volatile LONG connected = 0;
static volatile LONG exitCode = 0;

static void say(const std::string &json) {
    std::string line = json + "\n";
    DWORD n = 0;
    EnterCriticalSection(&outputLock);
    BOOL ok = WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), line.data(), (DWORD)line.size(), &n, NULL);
    LeaveCriticalSection(&outputLock);
    if (!ok) SetEvent(quitEvent);
}

static std::string quoted(const std::string &text) {
    std::string out = "\"";
    for (size_t i = 0; i < text.size(); i++) {
        unsigned char c = (unsigned char)text[i];
        if (c == '"' || c == '\\') { out += '\\'; out += (char)c; }
        else if (c < 32) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); out += b; }
        else out += (char)c;
    }
    return out + "\"";
}

static void message(const char *type, const std::string &text) {
    say(std::string("{\"type\":\"") + type + "\",\"message\":" + quoted(text) + "}");
}

static std::string failed(const char *what, HRESULT hr) {
    char b[160];
    snprintf(b, sizeof b, "%s failed (0x%08lx)", what, (unsigned long)hr);
    return b;
}

static void fatal(const std::string &text, int code) {
    message("error", text);
    InterlockedExchange(&exitCode, code);
    SetEvent(quitEvent);
}

static std::wstring deviceId(IMMDevice *device) {
    LPWSTR id = NULL;
    std::wstring out;
    if (SUCCEEDED(device->GetId(&id)) && id) out = id;
    if (id) CoTaskMemFree(id);
    return out;
}

class Source {
public:
    // `wanted` is empty for the default device.
    Source(const char *name, bool loopback, const std::wstring &wanted)
        : name(name), loopback(loopback), wanted(wanted), device(NULL), client(NULL), capture(NULL),
          troubled(false) {}

    bool active() const { return capture != NULL; }
    const char *label() const { return name; }
    SourceTimeline timeline;

    // Called about once a second: opens a missing device and follows a changed default.
    void maintain(IMMDeviceEnumerator *devices) {
        if (capture && wanted.empty()) {
            IMMDevice *current = NULL;
            if (SUCCEEDED(devices->GetDefaultAudioEndpoint(flow(), eConsole, &current))) {
                bool changed = deviceId(current) != openId;
                current->Release();
                if (changed) {
                    message("info", std::string(name) + ": the default device changed");
                    close();
                }
            }
        }
        if (!capture) open(devices);
    }

    void drain(int64_t t0Hns, MixRing &ring) {
        while (capture) {
            UINT32 packet = 0;
            HRESULT hr = capture->GetNextPacketSize(&packet);
            if (FAILED(hr)) return lost("GetNextPacketSize", hr);
            if (!packet) return;
            BYTE *data = NULL;
            UINT32 frames = 0;
            DWORD flags = 0;
            UINT64 devicePosition = 0, packetHns = 0;
            hr = capture->GetBuffer(&data, &frames, &flags, &devicePosition, &packetHns);
            if (FAILED(hr)) return lost("GetBuffer", hr);
            scratch.resize(frames);
            if (frames) {
                if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) || !data) memset(scratch.data(), 0, frames * sizeof(Frame));
                else memcpy(scratch.data(), data, frames * sizeof(Frame));
            }
            hr = capture->ReleaseBuffer(frames);
            bool timed = !(flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) && packetHns != 0;
            int64_t start = timed ? (int64_t)packetHns : nowHns() - (int64_t)frames * 10000000 / RATE;
            double at = (double)(start - t0Hns) * RATE / 1e7;
            timeline.push(scratch.data(), frames, at, timed, ring);
            if (FAILED(hr)) return lost("ReleaseBuffer", hr);
        }
    }

    void close() {
        if (client) client->Stop();
        if (capture) capture->Release();
        if (client) client->Release();
        if (device) device->Release();
        capture = NULL;
        client = NULL;
        device = NULL;
        timeline.restart();
    }

private:
    EDataFlow flow() const { return loopback ? eRender : eCapture; }

    void lost(const char *what, HRESULT hr) {
        warn(failed(what, hr) + "; recording silence until the device is back");
        close();
    }

    // One warning per episode, however long the device stays away.
    void warn(const std::string &text) {
        if (!troubled) message("warning", std::string(name) + ": " + text);
        troubled = true;
    }

    void open(IMMDeviceEnumerator *devices) {
        HRESULT hr = wanted.empty() ? devices->GetDefaultAudioEndpoint(flow(), eConsole, &device)
                                    : devices->GetDevice(wanted.c_str(), &device);
        const char *step = "finding the device";
        if (SUCCEEDED(hr)) {
            step = "Activate";
            hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, NULL, (void **)&client);
        }
        if (SUCCEEDED(hr)) {
            step = "Initialize";
            WAVEFORMATEX format = stereoFloat();
            DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
            if (loopback) flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
            hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 10000000, 0, &format, NULL);
        }
        if (SUCCEEDED(hr)) {
            step = "GetService";
            hr = client->GetService(__uuidof(IAudioCaptureClient), (void **)&capture);
        }
        if (SUCCEEDED(hr)) {
            step = "Start";
            hr = client->Start();
        }
        if (FAILED(hr)) {
            warn(failed(step, hr) + "; recording silence and retrying");
            close();
            return;
        }
        openId = deviceId(device);
        message("info", std::string(name) + (troubled ? ": recovered, capturing " : ": capturing ") + narrow(openId.c_str()));
        troubled = false;
    }

    const char *name;
    bool loopback;
    std::wstring wanted, openId;
    IMMDevice *device;
    IAudioClient *client;
    IAudioCaptureClient *capture;
    bool troubled;
    std::vector<Frame> scratch;
};

static DWORD WINAPI writer(LPVOID argument) {
    HANDLE pipe = (HANDLE)argument;
    if (!ConnectNamedPipe(pipe, NULL) && GetLastError() != ERROR_PIPE_CONNECTED) {
        fatal("ConnectNamedPipe failed", 4);
        return 0;
    }
    InterlockedExchange(&connected, 1);
    say("{\"type\":\"connected\"}");
    DWORD task = 0;
    AvSetMmThreadCharacteristicsW(L"Audio", &task);
    for (;;) {
        std::vector<int16_t> chunk;
        EnterCriticalSection(&queueLock);
        if (!queue_.empty()) {
            chunk.swap(queue_.front());
            queue_.pop_front();
            queuedFrames -= chunk.size() / 2;
        }
        LeaveCriticalSection(&queueLock);
        if (chunk.empty()) {
            WaitForSingleObject(queueEvent, 1000);
            continue;
        }
        const char *bytes = (const char *)chunk.data();
        DWORD left = (DWORD)(chunk.size() * sizeof(int16_t));
        while (left) {
            DWORD n = 0;
            if (!WriteFile(pipe, bytes, left, &n, NULL)) {
                fatal("the reader closed the audio pipe", 4);
                return 0;
            }
            bytes += n;
            left -= n;
        }
        InterlockedExchangeAdd64(&writtenFrames, (LONG64)(chunk.size() / 2));
    }
}

static DWORD WINAPI commands(LPVOID) {
    std::string text;
    char buffer[64];
    DWORD n = 0;
    while (ReadFile(GetStdHandle(STD_INPUT_HANDLE), buffer, sizeof buffer, &n, NULL) && n) {
        text.append(buffer, n);
        if (text.find("quit") != std::string::npos) break;
        if (text.size() > 256) text.erase(0, text.size() - 16);
    }
    SetEvent(quitEvent);
    return 0;
}

static int listDevices(IMMDeviceEnumerator *devices) {
    std::wstring fallback;
    IMMDevice *preferred = NULL;
    if (SUCCEEDED(devices->GetDefaultAudioEndpoint(eCapture, eConsole, &preferred))) {
        fallback = deviceId(preferred);
        preferred->Release();
    }
    IMMDeviceCollection *list = NULL;
    HRESULT hr = devices->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, &list);
    if (FAILED(hr)) { message("error", failed("EnumAudioEndpoints", hr)); return 1; }
    // PKEY_Device_FriendlyName
    static const PROPERTYKEY friendly = {
        { 0xa45c254e, 0xdf1c, 0x4efd, { 0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0 } }, 14 };
    UINT count = 0;
    list->GetCount(&count);
    for (UINT i = 0; i < count; i++) {
        IMMDevice *device = NULL;
        if (FAILED(list->Item(i, &device))) continue;
        std::wstring id = deviceId(device);
        std::string name = "(unnamed)";
        IPropertyStore *properties = NULL;
        if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, &properties))) {
            PROPVARIANT value;
            PropVariantInit(&value);
            if (SUCCEEDED(properties->GetValue(friendly, &value)) && value.vt == VT_LPWSTR) name = narrow(value.pwszVal);
            PropVariantClear(&value);
            properties->Release();
        }
        say("{\"type\":\"device\",\"id\":" + quoted(narrow(id.c_str())) + ",\"name\":" + quoted(name) +
            ",\"default\":" + (id == fallback ? "true" : "false") + "}");
        device->Release();
    }
    list->Release();
    say("{\"type\":\"done\"}");
    return 0;
}

static bool check(bool ok, const char *what, double value) {
    char b[200];
    snprintf(b, sizeof b, "%s  %s (%.3f)\n", ok ? "PASS" : "FAIL", what, value);
    fputs(b, stdout);
    return ok;
}

// Feeds the timeline from synthetic device clocks: an hour of drift, a silent gap, loud mixing.
static int selfTest() {
    bool ok = true;
    const double drifts[] = { 200e-6, -200e-6 };
    for (int d = 0; d < 2; d++) {
        MixRing ring(RATE * 4);
        SourceTimeline source;
        std::vector<Frame> packet(480);
        for (size_t i = 0; i < packet.size(); i++) packet[i].l = packet[i].r = 0.25f;
        std::vector<int16_t> out;
        double at = 0, worst = 0;
        long silent = 0;
        const int packets = 100 * 3600;
        for (int i = 0; i < packets; i++) {
            source.push(packet.data(), packet.size(), at, true, ring);
            at += 480.0 / (1 + drifts[d]);
            if (i > 1000 && fabs(source.errorSamples()) > worst) worst = fabs(source.errorSamples());
            int64_t target = (int64_t)at - LATENCY;
            if (target > ring.position()) {
                ring.take((size_t)(target - ring.position()), out);
                if (i > 1000) for (size_t k = 0; k < out.size(); k += 2) if (out[k] < 8000) silent++;
            }
        }
        ok &= check(worst < 48, "one hour of 200 ppm drift stays within 1 ms (worst error, samples)", worst);
        ok &= check(source.resyncCount() == 0, "drift is corrected without jumps", source.resyncCount());
        ok &= check(silent == 0, "no holes in a continuous signal", (double)silent);
        ok &= check(fabs(source.ppm() + drifts[d] * 1e6) < 20, "the correction matches the drift (ppm)", source.ppm());
        // Five seconds of silence: nothing delivered, then packets again.
        at += RATE * 5.0;
        while (ring.position() < (int64_t)at - LATENCY) ring.take(480, out);
        source.push(packet.data(), packet.size(), at, true, ring);
        ok &= check(source.resyncCount() == 1, "a silent gap is skipped with one jump", source.resyncCount());
    }
    MixRing ring(100);
    Frame loud = { 0.9f, -0.9f };
    ring.add(0, loud);
    ring.add(0, loud);
    std::vector<int16_t> out;
    ring.take(2, out);
    ok &= check(out[0] == 32767 && out[1] == -32767, "mixing clips instead of wrapping", out[0]);
    ok &= check(out[2] == 0 && out[3] == 0, "unwritten positions are silence", out[2]);
    ok &= check(!ring.add(0, loud), "late samples are refused", 0);
    fflush(stdout);
    return ok ? 0 : 1;
}

static void append(std::string &out, uint32_t value, int bytes) {
    for (int i = 0; i < bytes; i++) out += (char)((value >> (8 * i)) & 0xff);
}

// A short, quiet two-note sound built in memory: rising for success, falling for failure.
static int playTone(bool ok) {
    const int rate = 22050;
    const int notes[2] = { ok ? 880 : 330, ok ? 1320 : 262 };
    const int perNote = rate * (ok ? 90 : 180) / 1000;
    const uint32_t bytes = 2 * perNote * 2;
    std::string wave = "RIFF";
    append(wave, 36 + bytes, 4);
    wave += "WAVEfmt ";
    append(wave, 16, 4); append(wave, 1, 2); append(wave, 1, 2);
    append(wave, rate, 4); append(wave, rate * 2, 4); append(wave, 2, 2); append(wave, 16, 2);
    wave += "data";
    append(wave, bytes, 4);
    for (int n = 0; n < 2; n++) {
        for (int i = 0; i < perNote; i++) {
            double fade = (i < perNote - i ? i : perNote - i) / (rate * 0.01);
            if (fade > 1) fade = 1;
            int16_t sample = (int16_t)(sin(6.283185307179586 * notes[n] * i / rate) * 5000 * fade);
            append(wave, (uint16_t)sample, 2);
        }
    }
    return PlaySoundA(wave.data(), NULL, SND_MEMORY | SND_SYNC | SND_NODEFAULT) ? 0 : 1;
}

static std::string sourceStatus(Source *s) {
    if (!s) return "null";
    char b[200];
    snprintf(b, sizeof b, "{\"active\":%s,\"ppm\":%.1f,\"resyncs\":%u,\"dropped\":%llu}", s->active() ? "true" : "false",
             s->timeline.ppm(), s->timeline.resyncCount(), (unsigned long long)s->timeline.droppedCount());
    return b;
}

static int run(const std::vector<std::wstring> &args, IMMDeviceEnumerator *devices) {
    std::wstring pipeName, t0Text, parentText, systemText, micText;
    if (!option(args, L"pipe", pipeName) || !option(args, L"t0-us", t0Text) || !option(args, L"parent", parentText)) {
        message("error", "usage: --pipe=NAME --t0-us=N --parent=PID [--system=on|off] [--mic=off|default|ID]");
        return 2;
    }
    if (!option(args, L"system", systemText)) systemText = L"on";
    if (!option(args, L"mic", micText)) micText = L"off";

    HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)wcstoul(parentText.c_str(), NULL, 10));
    if (!parent) { message("error", "cannot watch the parent process"); return 2; }

    // T0 arrives as Unix time; everything here runs on the performance counter.
    FILETIME ft;
    GetSystemTimePreciseAsFileTime(&ft);
    int64_t counter = nowHns();
    int64_t wall = (int64_t)(((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime) - 116444736000000000LL;
    int64_t t0Hns = counter - (wall - wcstoll(t0Text.c_str(), NULL, 10) * 10);

    HANDLE pipe = CreateNamedPipeW(pipeName.c_str(), PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
                                   PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 0, 0, NULL);
    if (pipe == INVALID_HANDLE_VALUE) { message("error", "cannot create the audio pipe"); return 2; }

    Source *system = systemText == L"on" ? new Source("system audio", true, L"") : NULL;
    Source *mic = micText == L"off" ? NULL : new Source("microphone", false, micText == L"default" ? L"" : micText);
    std::vector<Source *> sources;
    if (system) sources.push_back(system);
    if (mic) sources.push_back(mic);

    DWORD task = 0;
    if (!AvSetMmThreadCharacteristicsW(L"Audio", &task)) message("info", "MMCSS priority unavailable");
    for (size_t i = 0; i < sources.size(); i++) sources[i]->maintain(devices);

    CreateThread(NULL, 0, writer, pipe, 0, NULL);
    CreateThread(NULL, 0, commands, NULL, 0, NULL);
    say("{\"type\":\"ready\"}");

    MixRing ring(RATE * 4);
    HANDLE waits[2] = { quitEvent, parent };
    int64_t lastMaintain = nowHns(), lastStatus = 0;
    std::vector<int16_t> chunk;
    // Wakes about every 10 to 16 ms; sleeps otherwise.
    while (WaitForMultipleObjects(2, waits, FALSE, 10) == WAIT_TIMEOUT) {
        int64_t now = nowHns();
        if (now - lastMaintain >= 10000000) {
            for (size_t i = 0; i < sources.size(); i++) sources[i]->maintain(devices);
            lastMaintain = now;
        }
        for (size_t i = 0; i < sources.size(); i++) sources[i]->drain(t0Hns, ring);
        int64_t target = (int64_t)((double)(nowHns() - t0Hns) * RATE / 1e7) - LATENCY;
        bool overflow = false;
        while (target > ring.position() && !overflow) {
            int64_t count = target - ring.position();
            if (count > RATE / 10) count = RATE / 10;
            ring.take((size_t)count, chunk);
            EnterCriticalSection(&queueLock);
            queue_.push_back(chunk);
            queuedFrames += (size_t)count;
            overflow = queuedFrames > MAX_QUEUED_FRAMES;
            LeaveCriticalSection(&queueLock);
            SetEvent(queueEvent);
        }
        if (overflow) fatal("the audio pipe is not being read", 3);
        if (now - lastStatus >= 20000000) {
            char b[128];
            snprintf(b, sizeof b, "{\"type\":\"status\",\"connected\":%s,\"frames\":%lld,\"written\":%lld,",
                     connected ? "true" : "false", (long long)ring.position(),
                     (long long)InterlockedExchangeAdd64(&writtenFrames, 0));
            say(std::string(b) + "\"system\":" + sourceStatus(system) + ",\"mic\":" + sourceStatus(mic) + "}");
            lastStatus = now;
        }
    }
    return (int)exitCode;
}

int main() {
    InitializeCriticalSection(&outputLock);
    InitializeCriticalSection(&queueLock);
    quitEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    queueEvent = CreateEventW(NULL, FALSE, FALSE, NULL);
    std::vector<std::wstring> args = commandLine();
    std::wstring unused;
    if (option(args, L"self-test", unused)) return selfTest();
    std::wstring tone;
    if (option(args, L"tone", tone)) return playTone(tone != L"fail");

    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    IMMDeviceEnumerator *devices = NULL;
    if (SUCCEEDED(hr)) {
        hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), NULL, CLSCTX_ALL,
                              __uuidof(IMMDeviceEnumerator), (void **)&devices);
    }
    if (FAILED(hr)) { message("error", failed("starting Windows audio", hr)); return 1; }
    int code = option(args, L"list-devices", unused) ? listDevices(devices) : run(args, devices);
    // The writer or stdin thread may still be blocked; end the process without waiting for them.
    ExitProcess((UINT)code);
}
