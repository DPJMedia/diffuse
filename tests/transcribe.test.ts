import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  ownership: vi.fn(),
  rateLimit: vi.fn(),
  from: vi.fn(),
}))

vi.mock('@/lib/security/rate-limit', () => ({
  checkRateLimit: mocks.rateLimit,
  getRateLimitHeaders: () => ({ 'X-RateLimit-Limit': '10' }),
}))
vi.mock('@/lib/security/authorization', () => ({
  requireAuth: mocks.auth,
  requireRecordingOwnership: mocks.ownership,
  unauthorizedResponse: () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  forbiddenResponse: () => NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
}))

import { POST } from '@/app/api/transcribe/route'

const recordingId = '12345678-1234-1234-1234-123456789abc'
const audioUrl = 'https://example.supabase.co/storage/v1/object/sign/recordings/audio.mp3?token=private-audio-token'
const transcript = {
  id: 'provider-transcript-id',
  status: 'completed',
  text: 'The council approved the budget. The meeting then adjourned.',
  chapters: null,
}
let fetchMock: ReturnType<typeof vi.fn>
let query: { update: ReturnType<typeof vi.fn>; eq: ReturnType<typeof vi.fn>; select: ReturnType<typeof vi.fn>; single: ReturnType<typeof vi.fn> }

function request(body: unknown = { audioUrl, recordingId }) {
  return new NextRequest('https://www.diffuse.press/api/transcribe', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  })
}

function providerRejects(message: string, status = 400) {
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: message }), { status }))
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('ASSEMBLYAI_API_KEY', 'test-only-provider-key')
  vi.stubEnv('OPENROUTER', '')
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  query = { update: vi.fn(), eq: vi.fn(), select: vi.fn(), single: vi.fn() }
  query.update.mockReturnValue(query)
  query.eq.mockReturnValue(query)
  query.select.mockReturnValue(query)
  query.single.mockResolvedValue({ data: { id: recordingId }, error: null })
  mocks.from.mockReturnValue(query)
  mocks.auth.mockResolvedValue({ user: { id: 'user-id' }, supabase: { from: mocks.from } })
  mocks.ownership.mockResolvedValue(undefined)
  mocks.rateLimit.mockResolvedValue(null)
  // Exercise the real AssemblyAI SDK's serialization, polling, and thrown errors.
  fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify(transcript)))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('transcription endpoint', () => {
  it('preserves the provider request and saves the transcript with a fallback title', async () => {
    const response = await POST(request({ audioUrl, recordingId, autoSave: true, currentTitle: '' }))
    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data.transcription).toBe(transcript.text)
    expect(data.finalTitle).toBe('The council approved the budget')
    const [url, options] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.assemblyai.com/v2/transcript')
    const submitted = JSON.parse(options.body)
    expect(submitted.audio_url).toBe(audioUrl)
    expect(submitted).not.toHaveProperty('auto_chapters')
    expect(submitted).not.toHaveProperty('speech_model')
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      title: data.finalTitle, transcription: transcript.text,
      original_transcription: transcript.text, status: 'transcribed',
    }))
    expect(response.headers.get('X-RateLimit-Limit')).toBe('10')
  })

  it('preserves speaker timestamps, names, and duration when saving', async () => {
    const utterances = [{ speaker: 'A', text: 'My name is John Smith.', start: 0, end: 3500 }]
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      ...transcript, utterances, audio_duration: 4,
    })))
    const response = await POST(request({ audioUrl, recordingId, autoSave: true }))
    const data = await response.json()
    expect(data.transcription).toBe('[0:00] A: My name is John Smith.')
    expect(data.utterances).toEqual(utterances)
    expect(data.detectedSpeakerNames).toEqual({ A: 'John Smith' })
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      utterances, original_utterances: utterances, duration: 4,
      detected_speaker_names: { A: 'John Smith' },
    }))
  })

  it('reuses a completed provider job without submitting and charging again', async () => {
    query.single.mockResolvedValueOnce({ data: { transcript_id: 'existing-job' }, error: null })
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.assemblyai.com/v2/transcript/existing-job')
    expect(fetchMock.mock.calls[0][1]?.method).not.toBe('POST')
  })

  it('preserves a user title', async () => {
    const response = await POST(request({ audioUrl, recordingId, autoSave: true, currentTitle: 'Council meeting' }))
    expect((await response.json()).finalTitle).toBe('Council meeting')
  })

  it('supports project audio without a recording ID', async () => {
    expect((await POST(request({ audioUrl }))).status).toBe(200)
    expect(mocks.ownership).not.toHaveBeenCalled()
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('does not overwrite the recording before manual confirmation', async () => {
    expect((await POST(request())).status).toBe(200)
    expect(query.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'transcribed' }))
  })

  it('reports missing configuration without contacting the provider and restores retry state', async () => {
    vi.stubEnv('ASSEMBLYAI_API_KEY', '')
    const response = await POST(request())
    expect(response.status).toBe(503)
    expect((await response.json()).code).toBe('TRANSCRIPTION_NOT_CONFIGURED')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(query.update).toHaveBeenCalledWith({ status: 'recorded' })
    expect(query.eq).toHaveBeenCalledWith('id', recordingId)
    expect(query.eq).toHaveBeenCalledWith('status', 'generating')
  })

  it.each([
    ['Invalid API key', 401, 'TRANSCRIPTION_CREDENTIALS', 503],
    ['Your current account balance is negative. Please top up to continue using the API.', 402, 'TRANSCRIPTION_BILLING', 503],
    ['Too many requests', 429, 'TRANSCRIPTION_BUSY', 503],
    ['Request timed out', 504, 'TRANSCRIPTION_TIMEOUT', 504],
    ['Download failed', 400, 'TRANSCRIPTION_AUDIO', 422],
    ['Provider temporarily unavailable', 500, 'TRANSCRIPTION_PROVIDER', 502],
  ])('handles provider rejection: %s', async (message, upstreamStatus, code, status) => {
    providerRejects(`${message}: ${audioUrl} test-only-provider-key`, upstreamStatus)
    const response = await POST(request())
    expect(response.status).toBe(status)
    const body = await response.json()
    expect(body.code).toBe(code)
    expect(body.error).not.toContain('Internal server error')
    expect(JSON.stringify(body)).not.toMatch(/private-audio-token|test-only-provider-key/)
    expect(query.update).toHaveBeenCalledWith({ status: 'recorded' })
  })

  it('handles a failed transcript returned during polling', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ...transcript, status: 'error', error: 'Invalid audio' })))
    const response = await POST(request())
    expect(response.status).toBe(422)
    expect((await response.json()).code).toBe('TRANSCRIPTION_AUDIO')
  })

  it.each([null, { code: '42703' }])('does not report success if saving returns no row or an error', async (error) => {
    query.single.mockResolvedValue({ data: null, error })
    const response = await POST(request({ audioUrl, recordingId, autoSave: true }))
    expect(response.status).toBe(500)
    expect((await response.json()).code).toBe('TRANSCRIPTION_SAVE_FAILED')
    expect(query.update).toHaveBeenLastCalledWith({ status: 'recorded' })
  })

  it('keeps the original service error if recovery fails', async () => {
    vi.stubEnv('ASSEMBLYAI_API_KEY', '')
    mocks.from.mockImplementation(() => { throw new Error('Database offline') })
    expect((await POST(request())).status).toBe(503)
  })

  it('rejects an unauthenticated user before provider submission or database writes', async () => {
    mocks.auth.mockRejectedValue(new Error('Unauthorized'))
    expect((await POST(request())).status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('does not submit or reset a recording belonging to someone else', async () => {
    mocks.ownership.mockRejectedValue(new Error('Forbidden'))
    expect((await POST(request())).status).toBe(403)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('retains input validation', async () => {
    expect((await POST(request({ audioUrl: 'not-a-url' }))).status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('retains rate limiting', async () => {
    mocks.rateLimit.mockResolvedValue(NextResponse.json({ error: 'Rate limited' }, { status: 429 }))
    expect((await POST(request())).status).toBe(429)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
