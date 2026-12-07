"""Local speech endpointing on 20 ms frames. Boundaries only: no identity or authority."""
from collections import deque
import uuid

RATE = 24000
FRAME_BYTES = RATE * 2 * 20 // 1000  # 960 bytes: 20 ms of 24 kHz mono PCM16
VAD_RATE = 16000
VAD_FRAME_BYTES = VAD_RATE * 2 * 20 // 1000  # 640 bytes

# Initial tuning from the reviewed plan. Change only against retained fixtures.
TUNING = {"preroll_frames": 15, "onset_window": 5, "onset_voiced": 3,
          "trailing_frames": 45, "max_frames": 3000, "batch_frames": 5}


class Endpointer:
    """Turns a continuous 24 kHz frame stream into bounded utterances.

    `is_speech(frame16)` classifies the separate 16 kHz VAD copy; the original
    24 kHz frames are what Node receives for recognition. Emits, in order:
    speech_started, utterance_audio (batched), speech_stopped(reason).
    """

    def __init__(self, is_speech, emit, tuning=None, new_id=None):
        self.is_speech, self.emit = is_speech, emit
        self.t = {**TUNING, **(tuning or {})}
        self.new_id = new_id or (lambda: str(uuid.uuid4()))
        self.preroll = deque(maxlen=self.t["preroll_frames"])
        self.window = deque(maxlen=self.t["onset_window"])
        self.utterance = None
        self.batch = []
        self.frames = 0
        self.silence = 0

    def push(self, frame24, frame16):
        if len(frame24) != FRAME_BYTES or len(frame16) != VAD_FRAME_BYTES:
            raise ValueError("endpoint_frame_invalid")
        voiced = bool(self.is_speech(frame16))
        if self.utterance is None:
            self.preroll.append(frame24)
            self.window.append(voiced)
            if sum(self.window) >= self.t["onset_voiced"]:
                self.utterance = self.new_id()
                self.frames, self.silence = 0, 0
                self.emit("speech_started", utterance_id=self.utterance)
                for frame in self.preroll:
                    self._capture(frame)
                self.preroll.clear()
                self.window.clear()
                self._check_limit()
            return
        self._capture(frame24)
        self.silence = 0 if voiced else self.silence + 1
        if self.silence >= self.t["trailing_frames"]:
            self._stop("silence")
        else:
            self._check_limit()

    def _capture(self, frame):
        self.batch.append(frame)
        self.frames += 1
        if len(self.batch) >= self.t["batch_frames"]:
            self._flush()

    def _flush(self):
        if self.batch and self.utterance:
            self.emit("utterance_audio", utterance_id=self.utterance, audio=b"".join(self.batch))
        self.batch = []

    def _check_limit(self):
        if self.utterance and self.frames >= self.t["max_frames"]:
            self._stop("max_duration")

    def _stop(self, reason):
        self._flush()
        utterance, self.utterance = self.utterance, None
        self.silence = 0
        self.emit("speech_stopped", utterance_id=utterance, reason=reason)

    def reset(self):
        """Drop any capture in progress without emitting audio (End/Mute)."""
        self.utterance, self.batch = None, []
        self.preroll.clear()
        self.window.clear()
        self.frames = self.silence = 0
