// Test signal generator for the audio checks. Quiet (about -26 dBFS) and short.
//
//   stimulus --mode=flash --count=6 [--lead-ms=3000] [--period-ms=2017]
//       Covers the primary monitor with black; flashes it white together with a 60 ms beep.
//   stimulus --mode=tone --seconds=20
//       A continuous 440 Hz sine, no window.
// Esc closes the window.
#include "common.h"
#include <math.h>
#include <mmsystem.h>
#include <stdlib.h>

static const float LEVEL = 0.05f;
static bool escaped = false;

static LRESULT CALLBACK windowProc(HWND window, UINT m, WPARAM w, LPARAM l) {
    if (m == WM_KEYDOWN && w == VK_ESCAPE) escaped = true;
    if (m == WM_SETCURSOR) { SetCursor(NULL); return TRUE; }
    return DefWindowProcW(window, m, w, l);
}

static void paint(HWND window, bool white) {
    RECT r;
    GetClientRect(window, &r);
    HDC dc = GetDC(window);
    FillRect(dc, &r, (HBRUSH)GetStockObject(white ? WHITE_BRUSH : BLACK_BRUSH));
    ReleaseDC(window, dc);
    GdiFlush();
}

static int fail(const char *what, HRESULT hr) {
    fprintf(stderr, "%s failed (0x%08lx)\n", what, (unsigned long)hr);
    return 1;
}

int main() {
    std::vector<std::wstring> args = commandLine();
    std::wstring mode, value;
    if (!option(args, L"mode", mode) || (mode != L"flash" && mode != L"tone")) {
        fprintf(stderr, "usage: stimulus --mode=flash|tone [--count=N] [--seconds=N]\n");
        return 2;
    }
    bool flash = mode == L"flash";
    int count = option(args, L"count", value) ? _wtoi(value.c_str()) : 6;
    int leadMs = option(args, L"lead-ms", value) ? _wtoi(value.c_str()) : 3000;
    int periodMs = option(args, L"period-ms", value) ? _wtoi(value.c_str()) : 2017;
    int seconds = option(args, L"seconds", value) ? _wtoi(value.c_str()) : 20;
    if (count < 1 || count > 30 || leadMs < 500 || leadMs > 10000 || periodMs < 500 || periodMs > 10000 ||
        seconds < 1 || seconds > 120) {
        fprintf(stderr, "argument out of range\n");
        return 2;
    }

    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (FAILED(hr)) return fail("CoInitializeEx", hr);
    IMMDeviceEnumerator *devices = NULL;
    hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), NULL, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), (void **)&devices);
    if (FAILED(hr)) return fail("device enumerator", hr);
    IMMDevice *device = NULL;
    hr = devices->GetDefaultAudioEndpoint(eRender, eConsole, &device);
    if (FAILED(hr)) return fail("default render device", hr);
    IAudioClient *client = NULL;
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, NULL, (void **)&client);
    if (FAILED(hr)) return fail("Activate", hr);
    WAVEFORMATEX format = stereoFloat();
    hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                            1000000, 0, &format, NULL);
    if (FAILED(hr)) return fail("Initialize", hr);
    UINT32 size = 0;
    client->GetBufferSize(&size);
    IAudioRenderClient *render = NULL;
    hr = client->GetService(__uuidof(IAudioRenderClient), (void **)&render);
    if (FAILED(hr)) return fail("GetService", hr);

    HWND window = NULL;
    if (flash) {
        SetProcessDPIAware();
        WNDCLASSW c = {};
        c.lpfnWndProc = windowProc;
        c.hInstance = GetModuleHandleW(NULL);
        c.lpszClassName = L"ClipStimulus";
        c.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
        RegisterClassW(&c);
        window = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, c.lpszClassName, L"stimulus", WS_POPUP | WS_VISIBLE,
                                 0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN),
                                 NULL, NULL, c.hInstance, NULL);
        if (!window) { fprintf(stderr, "cannot create the window\n"); return 1; }
        paint(window, false);
    }

    const int64_t lead = (int64_t)leadMs * RATE / 1000;
    const int64_t period = (int64_t)periodMs * RATE / 1000;
    const int64_t beep = RATE * 60 / 1000;
    const int64_t total = flash ? lead + period * (count - 1) + RATE : (int64_t)seconds * RATE;
    std::vector<int64_t> when;         // counter time at which each beep reaches the audio engine
    size_t shown = 0;
    bool white = false;
    int64_t written = 0, whiteUntil = 0;

    timeBeginPeriod(1);
    hr = client->Start();
    if (FAILED(hr)) return fail("Start", hr);
    while (!escaped && (written < total || shown < when.size() || white)) {
        UINT32 padding = 0;
        if (FAILED(hr = client->GetCurrentPadding(&padding))) return fail("GetCurrentPadding", hr);
        // Keeps about 30 ms queued.
        int64_t want = (int64_t)RATE * 30 / 1000 - padding;
        if (want > (int64_t)(size - padding)) want = size - padding;
        if (want > total - written) want = total - written;
        if (want > 0) {
            BYTE *data = NULL;
            if (FAILED(hr = render->GetBuffer((UINT32)want, &data))) return fail("GetBuffer", hr);
            float *out = (float *)data;
            int64_t now = nowHns();
            for (int64_t i = 0; i < want; i++) {
                int64_t n = written + i;
                float v = 0;
                if (!flash) {
                    v = LEVEL * (float)sin(2 * 3.14159265358979 * 440 * (double)(n % RATE) / RATE);
                } else if (n >= lead && (n - lead) / period < count) {
                    int64_t inside = (n - lead) % period;
                    if (inside == 0) when.push_back(now + (int64_t)(padding + i) * 10000000 / RATE);
                    if (inside < beep) v = LEVEL * (float)sin(2 * 3.14159265358979 * 1000 * (double)inside / RATE + 1.5707963);
                }
                out[i * 2] = out[i * 2 + 1] = v;
            }
            if (FAILED(hr = render->ReleaseBuffer((UINT32)want, 0))) return fail("ReleaseBuffer", hr);
            written += want;
        }
        if (window) {
            MSG m;
            while (PeekMessageW(&m, NULL, 0, 0, PM_REMOVE)) DispatchMessageW(&m);
            int64_t now = nowHns();
            if (shown < when.size() && now >= when[shown]) {
                paint(window, true);
                white = true;
                whiteUntil = now + 1500000;
                shown++;
                printf("flash %u\n", (unsigned)shown);
                fflush(stdout);
            } else if (white && now >= whiteUntil) {
                paint(window, false);
                white = false;
            }
        }
        Sleep(1);
    }
    Sleep(100);
    client->Stop();
    timeEndPeriod(1);
    if (window) DestroyWindow(window);
    return escaped ? 3 : 0;
}
