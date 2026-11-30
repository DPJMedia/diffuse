export class TranscriptionError extends Error {
  constructor(message: string, public code: string, public status = 503) {
    super(message)
    this.name = 'TranscriptionError'
  }
}

export function providerError(error: unknown): TranscriptionError {
  const message = error instanceof Error ? error.message : String(error)
  if (/api.?key|unauthorized|not authorized|authentication|\b401\b|\b403\b/i.test(message)) {
    return new TranscriptionError(
      'Transcription is unavailable because the service credentials need attention. Please contact an administrator.',
      'TRANSCRIPTION_CREDENTIALS'
    )
  }
  if (/insufficient|balance|credit|payment|billing|\b402\b/i.test(message)) {
    return new TranscriptionError(
      'Transcription is unavailable because the AssemblyAI account is out of credit. Please ask an administrator to add credit, then retry this recording.',
      'TRANSCRIPTION_BILLING'
    )
  }
  if (/rate.?limit|too many requests|\b429\b/i.test(message)) {
    return new TranscriptionError('The transcription service is busy. Please try again shortly.', 'TRANSCRIPTION_BUSY')
  }
  if (/timeout|timed out|timedout/i.test(message)) {
    return new TranscriptionError(
      'Transcription timed out. Please retry with a shorter recording.',
      'TRANSCRIPTION_TIMEOUT',
      504
    )
  }
  if (/download|invalid audio|unsupported.*(audio|format)|audio.*(invalid|unsupported)/i.test(message)) {
    return new TranscriptionError(
      'The transcription service could not read the audio. Please retry or upload a valid MP3, WAV, or M4A file.',
      'TRANSCRIPTION_AUDIO',
      422
    )
  }
  return new TranscriptionError(
    'The transcription service could not process this recording. Please try again or contact an administrator.',
    'TRANSCRIPTION_PROVIDER',
    502
  )
}

