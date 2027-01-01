// Which of the user's pointer moves input.watch reports, and as what.
#pragma once

#include <cstdint>

namespace win32 {

struct PointerMotion {
    static constexpr uint64_t kEveryMs = 100;  // one report, and one more when the motion changes
    static constexpr uint64_t kRestMs = 180;   // the gesture ends

    // The move's motion, or nullptr for one that is held back. distance: in counts, whatever the pixel scale; below 0 for an
    // absolute device, which has no safe delta and takes over at once. gesture: another number than the last move's begins
    // a gesture of its own, whose first move is always reported.
    const char* reported(uint64_t now, double distance, bool dragging, uint64_t gesture) {
        if (now - previous_ >= kRestMs || !previous_ || gesture != gesture_) {
            gesture_ = gesture;
            began_ = now;
            distance_ = 0;
            prior_ = Motion::none;
        }
        previous_ = now;
        if (distance > 0) distance_ += distance;
        const bool sustained = distance < 0 || now - began_ >= kEveryMs || distance_ > 12 ||
                               prior_ == Motion::drag || prior_ == Motion::continuous;
        const Motion motion = dragging ? Motion::drag : sustained ? Motion::continuous : Motion::nudge;
        const bool report = motion != prior_ || now - sent_ >= kEveryMs;
        prior_ = motion;
        if (!report) return nullptr;
        sent_ = now;
        return dragging ? "drag" : sustained ? "continuous" : "nudge";
    }

private:
    enum class Motion { none, nudge, continuous, drag };
    Motion prior_ = Motion::none;
    uint64_t began_ = 0, previous_ = 0, gesture_ = 0, sent_ = 0;
    double distance_ = 0;
};

}  // namespace win32
