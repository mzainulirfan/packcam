import assert from 'node:assert/strict'

import { DEFAULT_APP_SETTINGS } from '@pakti/shared/defaults'
import { mapChatSendsByRecordingId } from '@pakti/shared/recordings'
import { buildDailyVideoPath, buildRecordingFileName, normalizeVideoFormat, sanitizeVideoName } from '@pakti/shared/videoPath'
import type { RecordingChatSend } from '@pakti/types'

const startedAt = new Date(2026, 4, 18, 12, 34, 56, 789)

assert.equal(sanitizeVideoName('QC/A:B*C?'), 'QC_A_B_C_')
assert.equal(normalizeVideoFormat('mp4'), 'mp4')
assert.equal(normalizeVideoFormat('avi'), DEFAULT_APP_SETTINGS.videoFormat)

assert.equal(
  buildRecordingFileName('RESI/123', 'mp4', 'packing', startedAt),
  'packing_RESI_123_20260518_123456_789.mp4',
)

assert.equal(
  buildDailyVideoPath({ videoRootPath: '', videoFormat: 'mp4' }, 'RESI/123', 'qc', startedAt),
  'Documents/Pakti/videos/qc_RESI_123_20260518_123456_789.mp4',
)

assert.equal(
  buildDailyVideoPath({ videoRootPath: '', videoFormat: 'mp4' }, 'RESI/123', 'packing', startedAt, 'photo'),
  'Documents/Pakti/photos/packing_RESI_123_20260518_123456_789.jpg',
)

const sentBundle: RecordingChatSend = {
  id: 'sent-bundle',
  recordingId: 'qc-video',
  resiNumber: 'RESI-1',
  orderNumber: null,
  buyerUsername: 'buyer',
  taskType: 'qc',
  videoFilePath: 'share/qc.mp4',
  attachments: [
    { fileName: 'qc.mp4', filePath: 'share/qc.mp4', mimeType: 'video/mp4' },
    { fileName: 'packing.mp4', filePath: '/share/packing.mp4', mimeType: 'video/mp4' },
  ],
  status: 'sent',
  attempts: 0,
  messageTemplate: null,
  errorMessage: null,
  preparedAt: '2026-12-13T00:00:00Z',
  sentAt: '2026-12-13T00:00:00Z',
  createdAt: '2026-12-13T00:00:00Z',
  updatedAt: '2026-12-13T00:00:00Z',
}
const repeatedJob: RecordingChatSend = {
  ...sentBundle,
  id: 'pending-repeat',
  status: 'pending',
  updatedAt: '2026-12-13T00:01:00Z',
}
const photoOnly: RecordingChatSend = {
  ...sentBundle,
  id: 'photo-job',
  recordingId: 'packing-photo',
  videoFilePath: 'photos/older.jpg',
  attachments: undefined,
}
const byRecording = mapChatSendsByRecordingId([
  { id: 'qc-video', resiNumber: 'RESI-1', filePath: 'videos/qc.webm', shareFilePath: 'share/qc.mp4' },
  { id: 'packing-video', resiNumber: 'resi-1', filePath: 'videos/packing.webm', shareFilePath: 'share/packing.mp4' },
  { id: 'packing-photo', resiNumber: 'RESI-1', filePath: 'photos/older.jpg' },
  { id: 'packing-replacement', resiNumber: 'RESI-1', filePath: 'photos/new.jpg' },
], [sentBundle, repeatedJob, photoOnly])
assert.equal(byRecording.get('qc-video')?.id, sentBundle.id)
assert.equal(byRecording.get('packing-video')?.id, sentBundle.id)
assert.equal(byRecording.get('packing-photo')?.id, photoOnly.id)
assert.equal(byRecording.has('packing-replacement'), false)

console.log('Shared unit checks passed.')
