// Small pieces shared by the audio helper and the test stimulus.
#ifndef CLIP_COMMON_H
#define CLIP_COMMON_H

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <objbase.h>
#include <mmreg.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <avrt.h>
#include <shellapi.h>
#include <stdint.h>
#include <stdio.h>
#include <string>
#include <vector>

#ifndef AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
#define AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM 0x80000000
#endif
#ifndef AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
#define AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY 0x08000000
#endif

static const int RATE = 48000;

// The performance counter in 100 ns units, the unit WASAPI uses for packet times.
static inline int64_t nowHns() {
    static LARGE_INTEGER frequency = {};
    if (!frequency.QuadPart) QueryPerformanceFrequency(&frequency);
    LARGE_INTEGER c;
    QueryPerformanceCounter(&c);
    return (c.QuadPart / frequency.QuadPart) * 10000000 +
           (c.QuadPart % frequency.QuadPart) * 10000000 / frequency.QuadPart;
}

// 48 kHz stereo float. Windows converts to and from the device's own format.
static inline WAVEFORMATEX stereoFloat() {
    WAVEFORMATEX f = {};
    f.wFormatTag = 3; // WAVE_FORMAT_IEEE_FLOAT
    f.nChannels = 2;
    f.nSamplesPerSec = RATE;
    f.wBitsPerSample = 32;
    f.nBlockAlign = 8;
    f.nAvgBytesPerSec = RATE * 8;
    return f;
}

static inline std::string narrow(const wchar_t *text) {
    int n = WideCharToMultiByte(CP_UTF8, 0, text, -1, NULL, 0, NULL, NULL);
    if (n <= 1) return std::string();
    std::vector<char> out(n);
    WideCharToMultiByte(CP_UTF8, 0, text, -1, out.data(), n, NULL, NULL);
    return std::string(out.data());
}

// The value of "--name=value", or false if the argument is absent.
static inline bool option(const std::vector<std::wstring> &args, const wchar_t *name, std::wstring &value) {
    std::wstring prefix = std::wstring(L"--") + name;
    for (size_t i = 0; i < args.size(); i++) {
        if (args[i] == prefix) { value.clear(); return true; }
        if (args[i].compare(0, prefix.size() + 1, prefix + L"=") == 0) {
            value = args[i].substr(prefix.size() + 1);
            return true;
        }
    }
    return false;
}

static inline std::vector<std::wstring> commandLine() {
    int count = 0;
    wchar_t **raw = CommandLineToArgvW(GetCommandLineW(), &count);
    std::vector<std::wstring> args;
    for (int i = 1; raw && i < count; i++) args.push_back(raw[i]);
    if (raw) LocalFree(raw);
    return args;
}

#endif
