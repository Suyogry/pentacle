# Builder evidence before final review

Private retained bundle: `vibevoice-research-20261202`. Raw logs and synthetic
audio remain outside the public source tree. No operator speech or credentials
are included. Final source review and supported regression receipt remain due.

80 focused Node checks; 17 worker checks including actual Node/Python/WebRTC
interoperation with synthetic speech. Real pinned MPS inference, cancellation
and subsequent synthesis passed; this is not live conversation qualification.

Both web and desktop builds passed. These receipt hashes bind the builder logs:

- `focused-20261203.log`: `f295e5acf0bc54204119f23f2109a1b36b020fb7b4448aec139e414147412b58`
- `worker-final-builder.log`: `25dfd00a0921d819ecd79792545948dd8c8773afb29ed777474f9fd563f3bf34`
- `smoke-final-builder.log`: `97c7c6a76034a8d93ab5864e586d823bb7e977a9494741e47a1aafd20e0c12d6`
- `spec-qa.md`: `d58b5aa26e8b0f0b55823974ec527e4b27688c04251af4cdbaf2842cf8bd1c70`
- `python-environment.txt`: `b91d2f1f588410e96688c75dfba41307f88c45d6ec641be9d12f30e5131fba4c`
