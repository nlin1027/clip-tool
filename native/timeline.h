// Places one capture device's samples on the shared output timeline. No Windows calls here, so
// that `audio-helper --self-test` can exercise it with synthetic clocks.
#ifndef CLIP_TIMELINE_H
#define CLIP_TIMELINE_H

#include <math.h>
#include <stdint.h>
#include <string.h>
#include <vector>

struct Frame { float l, r; };

// The mix of all sources, indexed by output sample number (sample n belongs to time T0 + n/48000).
// Positions nobody writes stay zero, which is how silence is produced.
class MixRing {
public:
    explicit MixRing(size_t frames) : data(frames), emitted(0) {
        memset(data.data(), 0, data.size() * sizeof(Frame));
    }
    // False if the position was already sent or is too far ahead to hold.
    bool add(int64_t position, Frame f) {
        if (position < emitted || position >= emitted + (int64_t)data.size()) return false;
        Frame &slot = data[(size_t)(position % (int64_t)data.size())];
        slot.l += f.l;
        slot.r += f.r;
        return true;
    }
    // Takes the next `count` frames as clipped 16-bit stereo.
    void take(size_t count, std::vector<int16_t> &out) {
        out.resize(count * 2);
        for (size_t i = 0; i < count; i++) {
            Frame &slot = data[(size_t)(emitted % (int64_t)data.size())];
            out[i * 2] = clip(slot.l);
            out[i * 2 + 1] = clip(slot.r);
            slot.l = slot.r = 0;
            emitted++;
        }
    }
    int64_t position() const { return emitted; }
    static int16_t clip(float v) {
        if (!(v == v)) return 0; // NaN
        if (v > 1.0f) v = 1.0f;
        if (v < -1.0f) v = -1.0f;
        return (int16_t)lrintf(v * 32767.0f);
    }
private:
    std::vector<Frame> data;
    int64_t emitted;
};

// A device clock never runs at exactly the rate of the performance counter. Each packet carries the
// counter time of its first sample. Small differences are removed by resampling very slightly;
// large ones (silence, a glitch, another device) by jumping to the stated time.
class SourceTimeline {
public:
    static const int RESYNC = 1920;        // 40 ms
    SourceTimeline() : started(false), next(0), written(0), pos(1), average(0), ratio(1),
                       resyncs(0), dropped(0) {}

    // `at` is the output position the first input frame belongs to; ignored if `timed` is false.
    void push(const Frame *in, size_t count, double at, bool timed, MixRing &ring) {
        if (!count) return;
        double leftover = started ? (double)pending.size() - pos : 0.0;
        double error = started && timed ? at - ((double)next + leftover * ratio) : 0.0;
        if (!started || fabs(error) > RESYNC) {
            if (started) resyncs++;
            pending.assign(1, in[0]);
            pos = 1;
            next = (int64_t)llround(at);
            average = 0;
            ratio = 1;
            started = true;
        } else if (timed) {
            average += 0.05 * (error - average);
            double correction = average * 1e-5;
            if (correction > 0.002) correction = 0.002;
            if (correction < -0.002) correction = -0.002;
            ratio = 1 + correction;      // output samples per input sample
        }
        pending.insert(pending.end(), in, in + count);
        double step = 1.0 / ratio;
        while (pos + 2 < (double)pending.size()) {
            size_t i = (size_t)pos;
            float t = (float)(pos - (double)i);
            Frame f;
            f.l = cubic(pending[i - 1].l, pending[i].l, pending[i + 1].l, pending[i + 2].l, t);
            f.r = cubic(pending[i - 1].r, pending[i].r, pending[i + 1].r, pending[i + 2].r, t);
            // After a jump backwards, never add to a position this source has already filled.
            if (next >= written) {
                if (!ring.add(next, f)) dropped++;
                written = next + 1;
            }
            next++;
            pos += step;
        }
        size_t used = (size_t)pos - 1;
        if (used > pending.size()) used = pending.size();
        pending.erase(pending.begin(), pending.begin() + used);
        pos -= (double)used;
    }
    // The device was reopened: the next packet is placed by its time alone.
    void restart() { started = false; pending.clear(); pos = 1; }

    double ppm() const { return (ratio - 1) * 1e6; }
    double errorSamples() const { return average; }
    unsigned resyncCount() const { return resyncs; }
    uint64_t droppedCount() const { return dropped; }

private:
    static float cubic(float a, float b, float c, float d, float t) {
        return b + 0.5f * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
    }
    bool started;
    int64_t next, written;
    std::vector<Frame> pending;
    double pos, average, ratio;
    unsigned resyncs;
    uint64_t dropped;
};

#endif
