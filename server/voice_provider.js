'use strict';
const { RealtimeProvider } = require('./voice_realtime');
const { LocalSpeechProvider } = require('./voice_local_speech');
const { VoiceError } = require('./voice_config');

class VoiceProvider {
  constructor(config) {
    this.remote = new RealtimeProvider(config);
    this.local = config.speechBackend === 'vibevoice' ? new LocalSpeechProvider(config) : null;
    this.active = this.local || this.remote;
  }
  create(options) { return this.active.create(options); }
  readiness() { return this.local?.readiness() || { ready: true }; }
  hangup(id) {
    if (id.startsWith('local_')) {
      if (!this.local) throw new VoiceError('voice_local_cleanup_configuration_required', 503);
      return this.local.hangup(id);
    }
    return this.remote.hangup(id);
  }
  dispose() { this.local?.dispose(); }
}
module.exports = { VoiceProvider };
