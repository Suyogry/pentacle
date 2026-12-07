'use strict';
// Capture-ordered turn groups. A group is the unit of operator authority: it
// commits only when EVERY slot, in capture order, has a valid complete final
// transcript, nobody is speaking and the quiet grace has elapsed. Any failure
// fails the whole group; an earlier prefix is never released on its own.
const crypto = require('node:crypto');
const { BYTES_PER_SECOND } = require('./contract');

const LIMITS = { graceMs: 250, maxSlots: 4, maxGroupBytes: 60 * BYTES_PER_SECOND, maxText: 16000 };

class TurnGroups {
  constructor({ now = Date.now, limits = {} } = {}) {
    this.now = now; this.limits = { ...LIMITS, ...limits };
    this.epoch = 0;          // increments at every detected speech onset
    this.generation = 0;     // increments at End/Mute/control loss
    this.group = null;       // the single pending (unresolved) group
    this.slots = new Map();  // utterance_id -> slot, for the pending group only
    this.speaking = null;    // utterance_id currently capturing
  }
  // A detected onset. Creates the slot BEFORE any recognizer can answer, so
  // a later out-of-order final cannot release an earlier prefix.
  onset(utteranceId) {
    if (this.slots.has(utteranceId) || this.speaking) return this.fail('voice_capture_overlap');
    this.epoch++;
    if (!this.group || this.group.state !== 'pending') {
      this.group = { id: crypto.randomUUID(), revision: 0, state: 'pending', order: [], bytes: 0, committed: null };
      this.slots.clear();
    } else {
      // New speech before effect admission supersedes any committed snapshot.
      this.group.revision++; this.group.committed = null;
    }
    if (this.group.order.length >= this.limits.maxSlots) return this.fail('voice_group_limit');
    const slot = { id: utteranceId, state: 'capturing', bytes: 0, text: null, attempt: null, stoppedAt: null };
    this.slots.set(utteranceId, slot); this.group.order.push(utteranceId); this.speaking = utteranceId;
    return { group: this.group.id, revision: this.group.revision, epoch: this.epoch };
  }
  slot(utteranceId) {
    const slot = this.slots.get(utteranceId);
    return slot && this.group?.state === 'pending' ? slot : null;
  }
  audio(utteranceId, bytes) {
    const slot = this.slot(utteranceId);
    if (!slot || slot.state !== 'capturing') return false;
    slot.bytes += bytes; this.group.bytes += bytes;
    if (this.group.bytes > this.limits.maxGroupBytes) { this.fail('voice_group_audio_limit'); return false; }
    return true;
  }
  // Capture ended normally; recognition is now pending for this slot.
  stopped(utteranceId) {
    const slot = this.slot(utteranceId);
    if (!slot || slot.state !== 'capturing') return null;
    if (this.speaking === utteranceId) this.speaking = null;
    if (!slot.bytes) return this.fail('voice_capture_empty');
    slot.state = 'recognizing'; slot.stoppedAt = this.now(); slot.attempt = crypto.randomUUID();
    return slot.attempt;
  }
  // Only the winning attempt can finalize its slot. Text must be non-empty.
  recognized(utteranceId, attempt, text) {
    const slot = this.slot(utteranceId);
    if (!slot || slot.state !== 'recognizing' || slot.attempt !== attempt) return false;
    if (typeof text !== 'string' || !text.trim()) { this.fail('voice_transcript_empty'); return false; }
    slot.state = 'final'; slot.text = text;
    return true;
  }
  // Failed/lost/truncated/oversized capture or recognition fails the ENTIRE
  // pending group. Returns the failure for the caller to announce.
  fail(reason, utteranceId = null, attempt = null) {
    if (utteranceId) {
      const slot = this.slot(utteranceId);
      if (!slot || (attempt && slot.attempt !== attempt)) return null;
    }
    const group = this.group;
    if (!group || group.state !== 'pending') { this.speaking = null; return null; }
    group.state = 'failed'; group.reason = reason; group.committed = null;
    this.slots.clear(); this.speaking = null;
    return { failed: group.id, reason };
  }
  // Commit check. Returns an immutable snapshot once all predicates hold.
  // Repeated calls without intervening speech return the same snapshot.
  commit() {
    const group = this.group;
    if (!group || group.state !== 'pending' || this.speaking) return null;
    if (group.committed) return group.committed;
    const slots = group.order.map(id => this.slots.get(id));
    if (!slots.length || slots.some(slot => !slot || slot.state !== 'final')) return null;
    const last = Math.max(...slots.map(slot => slot.stoppedAt));
    if (this.now() - last < this.limits.graceMs) return null;
    const text = slots.map(slot => slot.text).join('\n');
    if (text.length > this.limits.maxText) { this.fail('voice_group_text_limit'); return null; }
    group.committed = Object.freeze({ id: crypto.randomUUID(), group_id: group.id, revision: group.revision,
      epoch: this.epoch, generation: this.generation, utterance_ids: Object.freeze([...group.order]), text });
    return group.committed;
  }
  // Synchronous authority guard: the exact snapshot is still the current,
  // unresolved revision and nobody has spoken since it committed.
  current(snapshot) {
    const group = this.group;
    return !!snapshot && !!group && group.state === 'pending' && group.committed === snapshot
      && group.id === snapshot.group_id && group.revision === snapshot.revision
      && this.epoch === snapshot.epoch && this.generation === snapshot.generation && !this.speaking;
  }
  // Mutation admitted, or the final no-tool reply was accepted. Later speech
  // starts a new group; corrections become new correlated follow-ups.
  resolve(snapshot) {
    if (!this.current(snapshot)) return false;
    this.group.state = 'resolved'; this.slots.clear();
    return true;
  }
  // End, Mute or loss of the control lease: nothing pending may complete.
  invalidate(reason = 'voice_input_invalidated') {
    this.generation++;
    const failed = this.fail(reason);
    this.speaking = null;
    return failed;
  }
  pending() { return this.group?.state === 'pending'; }
}

module.exports = { TurnGroups, LIMITS };
