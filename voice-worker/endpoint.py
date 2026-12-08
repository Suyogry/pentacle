"""Local speech endpointing on 20 ms frames. Boundaries only: no identity or authority."""
from array import array
from collections import deque
import math
import uuid

RATE = 24000
FRAME_BYTES = RATE * 2 * 20 // 1000  # 960 bytes: 20 ms of 24 kHz mono PCM16
VAD_RATE = 16000
VAD_FRAME_BYTES = VAD_RATE * 2 * 20 // 1000  # 640 bytes

# Calibrated 2026-12-07 against 46 operator recordings (production mic
# constraints) and synthetic noise, clicks and attenuated speech standing in
# for echo (see the speech-routing work item). A frame counts as voiced only
# when the VAD says speech AND it is at least the floor's level. `playing()`
# reports the worker's playback: None (listening), "tail" (playback ended under
# a second ago; its echo may still arrive) or "playing". While playing, onset
# needs more and louder speech so residual echo of the companion's own voice
# does not interrupt it. In the tail only the louder floor applies, so a quick
# "No." right after a question still counts. The preroll covers the longest
# window so the first word is kept; after playback only the onset window is
# kept, so the companion's own voice is not sent as part of the utterance.
TUNING = {"preroll_frames": 30, "onset_window": 10, "onset_voiced": 8, "floor_dbfs": -55.0,
          "playing_window": 20, "playing_voiced": 15, "playing_floor_dbfs": -35.0,
          "trailing_frames": 45, "max_frames": 3000, "batch_frames": 5}


def dbfs(frame16):
    """RMS level of a PCM16 frame in dBFS (-120 for digital silence)."""
    samples = array("h", frame16)
    power = sum(v * v for v in samples) / max(1, len(samples))
    return -120.0 if power <= 0 else 10 * math.log10(power / 32768.0 ** 2)


class Endpointer:
    """Turns a continuous 24 kHz frame stream into bounded utterances.

    `is_speech(frame16)` classifies the separate 16 kHz VAD copy; the original
    24 kHz frames are what Node receives for recognition. Emits, in order:
    speech_started, utterance_audio (batched), speech_stopped(reason).
    """

    def __init__(self, is_speech, emit, tuning=None, new_id=None, playing=None):
        self.is_speech, self.emit = is_speech, emit
        self.t = {**TUNING, **(tuning or {})}
        self.new_id = new_id or (lambda: str(uuid.uuid4()))
        self.playing = playing or (lambda: False)
        self.preroll = deque(maxlen=self.t["preroll_frames"])
        # (vad, level) per frame; the onset rule in force decides which count.
        self.window = deque(maxlen=max(self.t["onset_window"], self.t["playing_window"]))
        self.utterance = None
        self.batch = []
        self.frames = 0
        self.silence = 0

    def push(self, frame24, frame16):
        if len(frame24) != FRAME_BYTES or len(frame16) != VAD_FRAME_BYTES:
            raise ValueError("endpoint_frame_invalid")
        level = dbfs(frame16)
        vad = bool(self.is_speech(frame16))
        voiced = vad and level >= self.t["floor_dbfs"]
        if self.utterance is None:
            self.preroll.append(frame24)
            self.window.append((vad, level))
            state = self.playing()
            if not state:
                window, need, floor = self.t["onset_window"], self.t["onset_voiced"], self.t["floor_dbfs"]
            elif state == "tail":
                window, need, floor = self.t["onset_window"], self.t["onset_voiced"], self.t["playing_floor_dbfs"]
            else:
                window, need, floor = self.t["playing_window"], self.t["playing_voiced"], self.t["playing_floor_dbfs"]
            recent = list(self.window)[-window:]
            if sum(1 for v, db in recent if v and db >= floor) >= need:
                self.utterance = self.new_id()
                self.frames, self.silence = 0, 0
                self.emit("speech_started", utterance_id=self.utterance)
                for frame in (list(self.preroll)[-window:] if state else self.preroll):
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
