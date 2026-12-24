VERSION = 1
TEXT_MAX = 4000
HEAD_MAX = 8
OBSERVATION_STATES = ("ready", "declined", "unavailable", "expired", "cancelled", "failed")
ENDS = {"observation.settled", "model.finished", "speech.finished", "playback.ended", "playback.interrupted",
        "motion.ended", "cancel.acked", "dispatch.finished", "approval.decided", "approval.retired",
        "tool.settled", "turn.settled"}
