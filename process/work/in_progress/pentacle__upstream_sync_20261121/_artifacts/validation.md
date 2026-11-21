# Upstream integration validation

Candidate: pending.

Preimage fork main: `b9fce16c013694292b082b9452ee5476fc50d973`

Official main: `7eee1de89f3c8a8e52fd637445e6a95c984fc1de`

Validation evidence will be recorded after the merge candidate is frozen.

## Pre-promotion live continuity preimage

- Live daemon PID: `805`; source checkout restored to fork main before merge.
- Tracked chat-stream source digest: `48bc43a014cc8bd036fa1745e462cb1b08f167caf058533621a2cfcc6d7e40a3`.
- Launch-plist SHA-256: `572a4dc56213d6b5417c8583cd3fa7b95d5271e54a08b2b7cf65c39114333866`.
- Operator credential metadata: regular private file, mode `0600`, 219 bytes;
  no secret content was read into evidence.
- Authenticated `daemon.stats` read: passed; lifecycle instance is bound to PID
  805. Private command/path receipt remains outside the public tree.

Independent spec QA cycle 1 rejected integration in the live source checkout.
The sync branch now has a dedicated worktree and the spec requires unchanged
PID/instance/config readbacks around promotion.
