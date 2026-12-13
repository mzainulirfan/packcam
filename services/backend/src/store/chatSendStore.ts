import { randomUUID } from 'node:crypto'
import type { ChatSendStatus, RecordingChatSend } from '@pakti/types'

import { ensureServerStorage, getDb } from '../db'
import { appendFileAccessToken, normalizeFileAccessPath } from '../fileAccess'
import { broadcastBackendEvent } from '../realtime'

type ChatSendRow = {
  id: string
  recording_id: string
  order_id: string | null
  resi_number: string
  order_number: string | null
  buyer_username: string
  task_type: 'qc' | 'packing'
  video_file_path: string
  attachment_file_paths: string | null
  status: ChatSendStatus
  attempts: number
  message_template: string | null
  error_message: string | null
  message_sent_at: string | null
  claim_token: string | null
  claim_expires_at: string | null
  sending_attachment_path: string | null
  confirmed_attachment_paths: string | null
  prepared_at: string | null
  sent_at: string | null
  created_at: string
  updated_at: string
}

type RecordingForChatSend = {
  id: string
  resi_number: string
  order_number: string | null
  task_type: 'qc' | 'packing'
  status: 'recording' | 'completed' | 'error'
  media_type: 'video' | 'photo'
}

type ChatSendAttachment = {
  fileName: string
  filePath: string
  mimeType: string
}

type ChatSendShareFile = Partial<ChatSendAttachment> & { filePath: string }

type OrderForChatSend = {
  id: string
  order_number: string
  buyer_username: string | null
}

type AutoPrepareRecordingCandidate = {
  id: string
  resi_number: string
  task_type: 'qc' | 'packing'
  order_id: string | null
  buyer_username: string | null
  qc_chat_status: ChatSendStatus | null
  packing_chat_status: ChatSendStatus | null
}

export type AutoPrepareRecordingChatSendsResult = {
  created: RecordingChatSend[]
  skipped: Array<{ recordingId: string; resiNumber: string; reason: string }>
  failed: Array<{ recordingId: string; resiNumber: string; error: string }>
}

function db() {
  ensureServerStorage()
  return getDb()
}

function nowIso() {
  return new Date().toISOString()
}

function makeId(prefix: string) {
  return `${prefix}_${randomUUID()}`
}

const MAX_FAILED_ATTEMPTS = 3
const EXHAUSTED_PENDING_SQL = "status = 'pending' AND attempts >= ?"
const CLAIM_DURATION_MS = 10 * 60_000
const FROZEN_JOB_SQL = `(recording_chat_sends.status = 'sent' OR recording_chat_sends.sent_at IS NOT NULL
  OR COALESCE(recording_chat_sends.claim_expires_at, '') > @timestamp
  OR recording_chat_sends.sending_attachment_path IS NOT NULL OR recording_chat_sends.confirmed_attachment_paths IS NOT NULL
  OR recording_chat_sends.message_sent_at IS NOT NULL)`
const UNCONFIRMED_JOB_SQL = `(status <> 'sent' AND COALESCE(claim_expires_at, '') <= ?
  AND (sending_attachment_path IS NOT NULL OR sent_at IS NOT NULL
    OR (message_sent_at IS NOT NULL AND confirmed_attachment_paths IS NULL)))`
const CLAIMABLE_JOB_SQL = `status IN ('pending', 'failed', 'prepared')
  AND attempts < @maxAttempts
  AND sent_at IS NULL
  AND COALESCE(claim_expires_at, '') <= @timestamp
  AND sending_attachment_path IS NULL
  AND (message_sent_at IS NULL OR confirmed_attachment_paths IS NOT NULL)
  AND EXISTS (SELECT 1 FROM recordings WHERE id = recording_chat_sends.recording_id AND status = 'completed')`

function normalizeOptionalString(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function fileNameFromPath(filePath: string) {
  const normalized = filePath.replace(/\\/g, '/')
  return normalized.split('/').pop() || 'pakti-attachment'
}

function mimeTypeFromPath(filePath: string) {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  return 'video/mp4'
}

function normalizeAttachment(input: Partial<ChatSendAttachment> & { filePath: string }): ChatSendAttachment {
  return {
    fileName: normalizeOptionalString(input.fileName) ?? fileNameFromPath(input.filePath),
    filePath: input.filePath,
    mimeType: normalizeOptionalString(input.mimeType) ?? mimeTypeFromPath(input.filePath),
  }
}

function parseAttachments(value: string | null, fallbackFilePath: string) {
  const fallback = [normalizeAttachment({ filePath: fallbackFilePath })]
  if (!value) return fallback

  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) return fallback
    const attachments = parsed
      .map((item) => {
        if (!item || typeof item !== 'object') return null
        const filePath = normalizeOptionalString((item as { filePath?: unknown }).filePath)
        if (!filePath) return null
        return normalizeAttachment({
          fileName: normalizeOptionalString((item as { fileName?: unknown }).fileName) ?? undefined,
          filePath,
          mimeType: normalizeOptionalString((item as { mimeType?: unknown }).mimeType) ?? undefined,
        })
      })
      .filter((item): item is ChatSendAttachment => Boolean(item))
    return attachments.length > 0 ? attachments : fallback
  } catch {
    return fallback
  }
}

function withAttachmentUrls(attachments: ChatSendAttachment[], apiBaseUrl: string) {
  const base = apiBaseUrl.replace(/\/+$/, '')
  return attachments.map((attachment) => {
    const normalizedFilePath = attachment.filePath.startsWith('/') ? attachment.filePath : `/${attachment.filePath}`
    const fileUrl = apiBaseUrl ? `${base}/files${normalizedFilePath}` : undefined
    return {
      ...attachment,
      fileUrl: fileUrl ? appendFileAccessToken(fileUrl, attachment.filePath) : undefined,
    }
  })
}

function confirmedPaths(row: ChatSendRow): string[] {
  return row.confirmed_attachment_paths ? JSON.parse(row.confirmed_attachment_paths) as string[] : []
}

function getLocalTodayDateString() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}

function mapChatSend(row: ChatSendRow, apiBaseUrl = ''): RecordingChatSend {
  const normalizedFilePath = row.video_file_path.startsWith('/') ? row.video_file_path : `/${row.video_file_path}`
  const attachments = parseAttachments(row.attachment_file_paths, row.video_file_path)
  const videoUrl = apiBaseUrl ? `${apiBaseUrl.replace(/\/+$/, '')}/files${normalizedFilePath}` : undefined
  const exhausted = row.status === 'pending' && row.attempts >= MAX_FAILED_ATTEMPTS
  const sending = Boolean(row.claim_expires_at && row.claim_expires_at > nowIso())
  const unconfirmed = !sending && row.status !== 'sent' && Boolean(
    row.sending_attachment_path || row.sent_at || (row.message_sent_at && !row.confirmed_attachment_paths),
  )

  return {
    id: row.id,
    recordingId: row.recording_id,
    resiNumber: row.resi_number,
    orderNumber: row.order_number,
    buyerUsername: row.buyer_username,
    taskType: row.task_type,
    videoFilePath: row.video_file_path,
    videoUrl: videoUrl ? appendFileAccessToken(videoUrl, row.video_file_path) : undefined,
    attachments: withAttachmentUrls(attachments, apiBaseUrl),
    status: exhausted || unconfirmed ? 'failed' : row.status,
    attempts: row.attempts,
    messageTemplate: row.message_template,
    errorMessage: row.error_message ?? (unconfirmed ? 'Periksa Webchat sebelum mengirim ulang.'
      : exhausted ? 'Batas percobaan tercapai. Klik Retry untuk mengantrekan lagi.' : null),
    messageSentAt: row.message_sent_at,
    deliveryState: sending ? 'sending' : unconfirmed ? 'unconfirmed' : undefined,
    confirmedAttachmentPaths: row.status === 'sent' ? attachments.map((attachment) => attachment.filePath) : confirmedPaths(row),
    unconfirmedAttachmentPath: unconfirmed ? row.sending_attachment_path : null,
    preparedAt: row.prepared_at,
    sentAt: row.sent_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function getRecordingForChatSend(recordingId: string) {
  return db()
    .prepare(
      `SELECT id, resi_number, order_number, task_type, status, media_type
       FROM recordings
       WHERE id = ?
       LIMIT 1`,
    )
    .get(recordingId.trim()) as RecordingForChatSend | undefined
}

function getOrderForChatSend(recording: RecordingForChatSend, fallbackOrderNumber?: string | null) {
  const identifiers = [recording.resi_number, recording.order_number, fallbackOrderNumber]
    .map((value) => normalizeOptionalString(value))
    .filter((value, index, values): value is string => Boolean(value) && values.indexOf(value) === index)
  let fallback: OrderForChatSend | undefined

  for (const identifier of identifiers) {
    const row = db()
      .prepare(
        `SELECT id, order_number, buyer_username
         FROM orders
         WHERE source = 'shopee'
           AND (lower(tracking_number) = lower(?) OR lower(order_number) = lower(?))
         ORDER BY CASE WHEN buyer_username IS NULL OR buyer_username = '' THEN 1 ELSE 0 END ASC, updated_at DESC
         LIMIT 1`,
      )
      .get(identifier, identifier) as OrderForChatSend | undefined
    if (normalizeOptionalString(row?.buyer_username)) return row
    fallback ??= row
  }

  return fallback
}

function getChatSendRow(id: string) {
  return db()
    .prepare(
      `SELECT id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path,
              attachment_file_paths, status, attempts, message_template, error_message, message_sent_at, claim_token, claim_expires_at, sending_attachment_path, confirmed_attachment_paths, prepared_at, sent_at, created_at, updated_at
       FROM recording_chat_sends
       WHERE id = ?
       LIMIT 1`,
    )
    .get(id.trim()) as ChatSendRow | undefined
}

function getChatSendForRecording(recordingId: string, buyerUsername: string) {
  return db()
    .prepare(
      `SELECT id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path,
              attachment_file_paths, status, attempts, message_template, error_message, message_sent_at, claim_token, claim_expires_at, sending_attachment_path, confirmed_attachment_paths, prepared_at, sent_at, created_at, updated_at
       FROM recording_chat_sends
       WHERE recording_id = ? AND lower(buyer_username) = lower(?)
       LIMIT 1`,
    )
    .get(recordingId.trim(), buyerUsername.trim()) as ChatSendRow | undefined
}

export function prepareRecordingChatSend(input: {
  recordingId: string
  videoFilePath: string
  attachments?: ChatSendAttachment[]
  fallbackBuyerUsername?: string | null
  fallbackOrderNumber?: string | null
  messageTemplate?: string | null
  /**
   * Pertahankan status dan percobaan saat antrean otomatis memperbarui lampiran.
   * Jika QC sudah `sent`, bukti packing yang menyusul memakai job terpisah.
   */
  keepStatus?: boolean
}) {
  const recording = getRecordingForChatSend(input.recordingId)
  if (!recording) {
    throw new Error('Recording tidak ditemukan.')
  }

  if (recording.status !== 'completed') {
    throw new Error('Recording belum selesai.')
  }

  if (recording.task_type === 'qc' && recording.media_type !== 'video') {
    throw new Error('Dokumentasi QC yang dikirim ke Shopee Chat harus berupa video.')
  }

  const videoFilePath = normalizeOptionalString(input.videoFilePath)
  if (!videoFilePath) {
    throw new Error('Video share belum siap.')
  }

  const order = getOrderForChatSend(recording, input.fallbackOrderNumber)
  const buyerUsername = normalizeOptionalString(order?.buyer_username) ?? normalizeOptionalString(input.fallbackBuyerUsername)
  if (!buyerUsername) {
    if (!order) {
      throw new Error('Order Shopee untuk resi ini belum ada di Pakti. Isi username pembeli Shopee untuk kirim tanpa sync order.')
    }
    throw new Error('Order Shopee belum punya username pembeli. Isi username pembeli Shopee untuk kirim manual.')
  }
  const orderNumber = normalizeOptionalString(order?.order_number) ?? normalizeOptionalString(input.fallbackOrderNumber)

  const timestamp = nowIso()
  const id = makeId('chatsend')
  const attachments = (input.attachments?.length ? input.attachments : [{ filePath: videoFilePath, fileName: fileNameFromPath(videoFilePath), mimeType: 'video/mp4' }])
    .map((attachment) => normalizeAttachment(attachment))
  const defaultMessageTemplate = recording.task_type === 'packing'
    ? `Halo kak ${buyerUsername}, sebagai pelengkap berikut dokumentasi packing untuk pesanan ${orderNumber ?? '-'} resi ${recording.resi_number}.`
    : `Halo kak ${buyerUsername}, berikut video dokumentasi paket untuk pesanan ${orderNumber ?? '-'} resi ${recording.resi_number}.`
  const messageTemplate =
    normalizeOptionalString(input.messageTemplate) ??
    defaultMessageTemplate
  db().prepare(
    `INSERT INTO recording_chat_sends (
       id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path, attachment_file_paths,
       status, message_template, created_at, updated_at
      ) VALUES (
       @id, @recordingId, @orderId, @resiNumber, @orderNumber, @buyerUsername, @taskType, @videoFilePath, @attachments,
       'pending', @messageTemplate, @timestamp, @timestamp
      )
     ON CONFLICT(recording_id, buyer_username) DO UPDATE SET
       order_id = excluded.order_id,
       resi_number = excluded.resi_number,
       order_number = excluded.order_number,
       task_type = excluded.task_type,
       video_file_path = excluded.video_file_path,
       attachment_file_paths = excluded.attachment_file_paths,
       status = CASE
         WHEN recording_chat_sends.status = 'sent' OR @keepStatus = 1 THEN recording_chat_sends.status
         ELSE 'pending'
       END,
       attempts = CASE
         WHEN recording_chat_sends.status = 'sent' OR @keepStatus = 1 THEN recording_chat_sends.attempts
         ELSE 0
       END,
       message_template = excluded.message_template,
       error_message = CASE
         WHEN @keepStatus = 1 THEN recording_chat_sends.error_message
         ELSE NULL
       END,
       prepared_at = CASE
         WHEN recording_chat_sends.status = 'sent' OR @keepStatus = 1 THEN recording_chat_sends.prepared_at
         ELSE NULL
       END,
       updated_at = excluded.updated_at
       WHERE NOT ${FROZEN_JOB_SQL}`,
  ).run({
    id,
    recordingId: recording.id,
    orderId: order?.id ?? null,
    resiNumber: recording.resi_number,
    orderNumber,
    buyerUsername,
    taskType: recording.task_type,
    videoFilePath,
    attachments: JSON.stringify(attachments),
    messageTemplate,
    timestamp,
    keepStatus: input.keepStatus === true ? 1 : 0,
  })

  const row = db()
    .prepare(
      `SELECT id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path,
              attachment_file_paths, status, attempts, message_template, error_message, message_sent_at, claim_token, claim_expires_at, sending_attachment_path, confirmed_attachment_paths, prepared_at, sent_at, created_at, updated_at
       FROM recording_chat_sends
       WHERE recording_id = ? AND buyer_username = ?
       LIMIT 1`,
    )
    .get(recording.id, buyerUsername) as ChatSendRow

  broadcastBackendEvent('chat-sends-updated', { id: row.id, status: row.status })
  return mapChatSend(row)
}

function findCompletedRecordingForResi(resiNumber: string, taskType: 'qc' | 'packing', mediaType: 'video' | 'photo') {
  return db()
    .prepare(
      `SELECT id, resi_number, task_type, status, media_type
       FROM recordings
       WHERE lower(resi_number) = lower(?)
         AND task_type = ?
         AND media_type = ?
         AND status = 'completed'
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(resiNumber.trim(), taskType, mediaType) as RecordingForChatSend | undefined
}

function findLatestCompletedPackingProofForResi(resiNumber: string) {
  return db()
    .prepare(
      `SELECT id, resi_number, order_number, task_type, status, media_type
       FROM recordings
       WHERE lower(resi_number) = lower(?)
         AND task_type = 'packing'
         AND status = 'completed'
         AND media_type IN ('video', 'photo')
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(resiNumber.trim()) as RecordingForChatSend | undefined
}

async function preparePackingFollowupRecordingChatSend(input: {
  recording: RecordingForChatSend
  qcVideo: RecordingForChatSend
  keepStatus?: boolean
  prepareShareFile: (recordingId: string) => Promise<ChatSendShareFile>
}) {
  const qcOrder = getOrderForChatSend(input.qcVideo)
  const savedQcJob = db()
    .prepare(
      `SELECT id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path,
              attachment_file_paths, status, attempts, message_template, error_message, message_sent_at, claim_token, claim_expires_at, sending_attachment_path, confirmed_attachment_paths, prepared_at, sent_at, created_at, updated_at
       FROM recording_chat_sends
       WHERE recording_id = ? AND task_type = 'qc'
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(input.qcVideo.id) as ChatSendRow | undefined
  const buyerUsername = normalizeOptionalString(qcOrder?.buyer_username) ?? normalizeOptionalString(savedQcJob?.buyer_username)
  if (!buyerUsername) {
    throw new Error('Order Shopee belum memiliki username pembeli untuk follow-up packing.')
  }

  const qcJob = getChatSendForRecording(input.qcVideo.id, buyerUsername)
  if (qcJob?.status !== 'sent') {
    throw new Error('Video QC harus terkirim sebelum bukti packing dikirim menyusul.')
  }

  const existingFollowup = getChatSendForRecording(input.recording.id, buyerUsername)
  if (existingFollowup) {
    const job = mapChatSend(existingFollowup)
    return !input.keepStatus && (job.status === 'failed' || job.status === 'cancelled')
      ? retryChatSend(job.id)
      : job
  }

  const packingFile = normalizeAttachment(await input.prepareShareFile(input.recording.id))
  const packingPath = normalizeFileAccessPath(packingFile.filePath)
  const sentAttachments = parseAttachments(qcJob.attachment_file_paths, qcJob.video_file_path)
  if (sentAttachments.some((attachment) => normalizeFileAccessPath(attachment.filePath) === packingPath)) {
    return mapChatSend(qcJob)
  }

  const mediaLabel = input.recording.media_type === 'photo' ? 'foto' : 'video'
  const orderNumber = normalizeOptionalString(qcOrder?.order_number) ?? input.recording.order_number

  return prepareRecordingChatSend({
    recordingId: input.recording.id,
    videoFilePath: packingFile.filePath,
    attachments: [packingFile],
    fallbackBuyerUsername: buyerUsername,
    fallbackOrderNumber: orderNumber,
    messageTemplate: `Halo kak ${buyerUsername}, sebagai pelengkap kami kirim ${mediaLabel} dokumentasi packing untuk pesanan ${orderNumber ?? '-'} resi ${input.recording.resi_number}.`,
    keepStatus: input.keepStatus,
  })
}

export async function prepareBundledRecordingChatSend(input: {
  recordingId: string
  messageTemplate?: string | null
  fallbackBuyerUsername?: string | null
  fallbackOrderNumber?: string | null
  keepStatus?: boolean
  prepareShareFile: (recordingId: string) => Promise<ChatSendShareFile>
}) {
  const source = getRecordingForChatSend(input.recordingId)
  if (!source) {
    throw new Error('Recording tidak ditemukan.')
  }
  if (source.status !== 'completed') {
    throw new Error('Recording belum selesai.')
  }

  let qcVideo: RecordingForChatSend | undefined
  let packingProof: RecordingForChatSend | undefined
  if (source.task_type === 'qc' && source.media_type === 'video') {
    qcVideo = source
    packingProof = findLatestCompletedPackingProofForResi(source.resi_number)
  } else if (source.task_type === 'packing') {
    qcVideo = findCompletedRecordingForResi(source.resi_number, 'qc', 'video')
    packingProof = source
  } else {
    throw new Error('Shopee Chat mendukung video QC dengan foto/video packing sebagai lampiran.')
  }

  if (!qcVideo) {
    throw new Error('Video QC untuk resi ini belum ada.')
  }

  if (source.task_type === 'packing') {
    const qcOrder = getOrderForChatSend(qcVideo, input.fallbackOrderNumber)
    const buyerUsername = normalizeOptionalString(qcOrder?.buyer_username) ?? normalizeOptionalString(input.fallbackBuyerUsername)
    const qcJob = buyerUsername ? getChatSendForRecording(qcVideo.id, buyerUsername) : undefined
    if (qcJob?.status === 'sent') {
      return preparePackingFollowupRecordingChatSend({
        recording: source,
        qcVideo,
        keepStatus: input.keepStatus,
        prepareShareFile: input.prepareShareFile,
      })
    }
  }

  const qcVideoFile = normalizeAttachment(await input.prepareShareFile(qcVideo.id))
  const attachments = [qcVideoFile]
  if (packingProof && packingProof.id !== qcVideo.id) {
    attachments.push(normalizeAttachment(await input.prepareShareFile(packingProof.id)))
  }

  return prepareRecordingChatSend({
    recordingId: qcVideo.id,
    videoFilePath: qcVideoFile.filePath,
    attachments,
    messageTemplate: input.messageTemplate,
    fallbackBuyerUsername: input.fallbackBuyerUsername,
    fallbackOrderNumber: input.fallbackOrderNumber,
    keepStatus: input.keepStatus,
  })
}

export async function prepareReadyRecordingChatSendsForToday(input: {
  limit?: number
  taskType?: 'qc' | 'packing'
  prepareShareFile: (recordingId: string) => Promise<{ filePath: string }>
}) {
  const limit = Math.min(20, Math.max(1, Math.floor(input.limit ?? 5)))
  const taskType = input.taskType === 'qc' ? 'qc' : 'packing'
  const today = getLocalTodayDateString()
  const scanLimit = limit * 5
  const candidates = db()
    .prepare(
      `SELECT r.id, r.resi_number, r.task_type,
              o.id AS order_id,
              o.buyer_username,
              (
                SELECT cs.status
                FROM recording_chat_sends cs
                WHERE lower(cs.resi_number) = lower(r.resi_number)
                  AND lower(cs.buyer_username) = lower(o.buyer_username)
                  AND cs.task_type = 'qc'
                  AND EXISTS (SELECT 1 FROM recordings AS proof WHERE proof.id = cs.recording_id AND proof.status = 'completed')
                ORDER BY cs.updated_at DESC
                LIMIT 1
              ) AS qc_chat_status,
              (
                SELECT cs.status
                FROM recording_chat_sends cs
                WHERE lower(cs.resi_number) = lower(r.resi_number)
                  AND lower(cs.buyer_username) = lower(o.buyer_username)
                  AND cs.task_type = 'packing' AND cs.recording_id = r.id
                ORDER BY cs.updated_at DESC
                LIMIT 1
              ) AS packing_chat_status
       FROM recordings r
       LEFT JOIN orders o
         ON o.source = 'shopee'
        AND lower(o.tracking_number) = lower(r.resi_number)
        WHERE r.status = 'completed'
          AND r.task_type = ?
          AND r.record_date = ?
          AND r.media_type IN ('video', 'photo')
        ORDER BY r.updated_at DESC
        LIMIT ?`,
    )
    .all(taskType, today, scanLimit) as AutoPrepareRecordingCandidate[]

  const result: AutoPrepareRecordingChatSendsResult = { created: [], skipped: [], failed: [] }
  const handledResis = new Set<string>()

  for (const recording of candidates) {
    if (result.created.length >= limit) break
    const resiKey = recording.resi_number.trim().toLowerCase()
    if (handledResis.has(resiKey)) continue

    if (!recording.order_id) {
      result.skipped.push({ recordingId: recording.id, resiNumber: recording.resi_number, reason: 'Order Shopee untuk resi ini belum ada.' })
      continue
    }

    if (!normalizeOptionalString(recording.buyer_username)) {
      result.skipped.push({ recordingId: recording.id, resiNumber: recording.resi_number, reason: 'Order Shopee belum punya username pembeli.' })
      continue
    }

    if (recording.packing_chat_status) {
      result.skipped.push({ recordingId: recording.id, resiNumber: recording.resi_number, reason: `Job packing sudah ${recording.packing_chat_status}.` })
      handledResis.add(resiKey)
      continue
    }

    if (taskType === 'qc' && recording.qc_chat_status) {
      result.skipped.push({ recordingId: recording.id, resiNumber: recording.resi_number, reason: `Job QC sudah ${recording.qc_chat_status}.` })
      handledResis.add(resiKey)
      continue
    }

    if (taskType === 'packing' && recording.qc_chat_status && recording.qc_chat_status !== 'sent') {
      result.skipped.push({ recordingId: recording.id, resiNumber: recording.resi_number, reason: `Job QC masih ${recording.qc_chat_status}.` })
      handledResis.add(resiKey)
      continue
    }

    try {
      const job = await prepareBundledRecordingChatSend({ recordingId: recording.id, keepStatus: true, prepareShareFile: input.prepareShareFile })
      if (job.status === 'sent') {
        result.skipped.push({ recordingId: recording.id, resiNumber: recording.resi_number, reason: 'Bukti sudah terkirim.' })
      } else result.created.push(job)
      handledResis.add(resiKey)
    } catch (error) {
      result.failed.push({
        recordingId: recording.id,
        resiNumber: recording.resi_number,
        error: error instanceof Error ? error.message : 'Gagal menyiapkan chat video otomatis.',
      })
    }
  }

  return result
}

export function listPendingChatSends(apiBaseUrl = '') {
  const rows = db()
    .prepare(
      `SELECT id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path,
              attachment_file_paths, status, attempts, message_template, error_message, message_sent_at, claim_token, claim_expires_at, sending_attachment_path, confirmed_attachment_paths, prepared_at, sent_at, created_at, updated_at
       FROM recording_chat_sends
        WHERE ${CLAIMABLE_JOB_SQL}
       ORDER BY updated_at ASC
       LIMIT 50`,
    )
    .all({ timestamp: nowIso(), maxAttempts: MAX_FAILED_ATTEMPTS }) as ChatSendRow[]

  return rows.map((row) => mapChatSend(row, apiBaseUrl))
}

export function claimChatSend(apiBaseUrl: string, requestedId?: string | null) {
  const timestamp = nowIso()
  const token = randomUUID()
  const row = db().prepare<ChatSendRow>(`
    UPDATE recording_chat_sends
    SET claim_token = @token, claim_expires_at = @expires, updated_at = @timestamp
    WHERE id = (
      SELECT id FROM recording_chat_sends
      WHERE (@requestedId IS NULL OR id = @requestedId)
        AND ${CLAIMABLE_JOB_SQL}
        AND NOT EXISTS (
          SELECT 1 FROM recording_chat_sends AS running
          WHERE lower(running.buyer_username) = lower(recording_chat_sends.buyer_username)
            AND running.claim_expires_at > @timestamp
        )
      ORDER BY updated_at ASC LIMIT 1
    )
    RETURNING *
  `).get({
    timestamp, token, expires: new Date(Date.now() + CLAIM_DURATION_MS).toISOString(),
    requestedId: requestedId?.trim() || null, maxAttempts: MAX_FAILED_ATTEMPTS,
  })
  if (!row) return null
  broadcastBackendEvent('chat-sends-updated', { id: row.id })
  return { ...mapChatSend(row, apiBaseUrl), claimToken: token }
}

export function updateClaimedChatSend(input: {
  id: string
  token: string
  action: 'start' | 'confirm' | 'sent' | 'failed' | 'cancelled'
  filePath?: string | null
  messageSent?: boolean
  error?: string | null
}) {
  const timestamp = nowIso()
  const row = getChatSendRow(input.id)
  if (!row || row.claim_token !== input.token || !row.claim_expires_at || row.claim_expires_at <= timestamp || row.status === 'sent' || row.status === 'cancelled') {
    throw new Error('Klaim job sudah tidak aktif.')
  }

  const paths = parseAttachments(row.attachment_file_paths, row.video_file_path).map((file) => file.filePath)
  const confirmed = confirmedPaths(row)
  let sendingAttachmentPath = row.sending_attachment_path
  let messageSentAt = row.message_sent_at
  let status: ChatSendStatus = row.status
  let attempts = row.attempts
  let claimToken: string | null = input.token
  let errorMessage: string | null = null
  const filePath = input.filePath ?? ''

  if (input.action === 'start') {
    if (sendingAttachmentPath || !paths.includes(filePath) || confirmed.includes(filePath)) {
      throw new Error('Lampiran tidak tersedia untuk pengiriman.')
    }
    sendingAttachmentPath = filePath
  } else if (input.action === 'confirm') {
    if (sendingAttachmentPath !== filePath) throw new Error('Lampiran tidak cocok dengan pengiriman berjalan.')
    confirmed.push(filePath)
    sendingAttachmentPath = null
    if (input.messageSent) messageSentAt ??= timestamp
  } else {
    if (input.action === 'sent' && (sendingAttachmentPath || paths.some((path) => !confirmed.includes(path)))) {
      throw new Error('Masih ada lampiran yang belum terkonfirmasi.')
    }
    status = input.action
    claimToken = null
    if (status === 'failed') attempts += 1
    errorMessage = normalizeOptionalString(input.error)
  }

  const updated = db().prepare<ChatSendRow>(`
    UPDATE recording_chat_sends
    SET status = @status, attempts = @attempts, claim_token = @claimToken,
        claim_expires_at = @expires, sending_attachment_path = @sendingAttachmentPath,
        confirmed_attachment_paths = @confirmed, message_sent_at = @messageSentAt,
        error_message = @errorMessage, updated_at = @timestamp,
        prepared_at = CASE WHEN @status = 'sent' THEN COALESCE(prepared_at, @timestamp) ELSE prepared_at END,
        sent_at = CASE WHEN @status = 'sent' THEN @timestamp ELSE sent_at END
    WHERE id = @id AND claim_token = @token AND claim_expires_at > @timestamp
      AND status <> 'sent' AND status <> 'cancelled'
      AND sending_attachment_path IS @previousAttachment
    RETURNING *
  `).get({
    id: row.id, token: input.token, timestamp, status, attempts, claimToken, sendingAttachmentPath,
    expires: claimToken ? new Date(Date.now() + CLAIM_DURATION_MS).toISOString() : null,
    confirmed: confirmed.length ? JSON.stringify(confirmed) : null, messageSentAt, errorMessage,
    previousAttachment: row.sending_attachment_path,
  })
  if (!updated) throw new Error('Klaim job sudah berubah.')
  broadcastBackendEvent('chat-sends-updated', { id: updated.id, status: updated.status })
  return mapChatSend(updated)
}

export function resolveUnconfirmedChatSend(id: string, wasDelivered: boolean, messageSent: boolean) {
  const timestamp = nowIso()
  const row = getChatSendRow(id)
  if (!row || mapChatSend(row).deliveryState !== 'unconfirmed') throw new Error('Job tidak menunggu konfirmasi.')
  const paths = parseAttachments(row.attachment_file_paths, row.video_file_path).map((file) => file.filePath)
  const confirmed = confirmedPaths(row)
  if (wasDelivered) confirmed.push(...(row.sending_attachment_path ? [row.sending_attachment_path] : paths))
  const sent = paths.every((path) => confirmed.includes(path))
  const updated = db().prepare<ChatSendRow>(`
    UPDATE recording_chat_sends
    SET status = @status, attempts = 0, sending_attachment_path = NULL, claim_token = NULL,
      claim_expires_at = NULL, confirmed_attachment_paths = @confirmed, message_sent_at = @messageSentAt,
      error_message = NULL, sent_at = @sentAt, updated_at = @timestamp
    WHERE id = @id AND status <> 'sent' AND COALESCE(claim_expires_at, '') <= @timestamp
      AND sending_attachment_path IS @previousAttachment
      AND (sending_attachment_path IS NOT NULL OR sent_at IS NOT NULL OR (message_sent_at IS NOT NULL AND confirmed_attachment_paths IS NULL))
    RETURNING *
  `).get({
    id: row.id, status: sent ? 'sent' : 'pending', timestamp, sentAt: sent ? timestamp : null,
    confirmed: JSON.stringify([...new Set(confirmed)]),
    messageSentAt: row.message_sent_at ?? (messageSent || sent ? timestamp : null),
    previousAttachment: row.sending_attachment_path,
  })
  if (!updated) throw new Error('Status job sudah berubah.')
  broadcastBackendEvent('chat-sends-updated', { id: updated.id, status: updated.status })
  return mapChatSend(updated)
}

/** Called inside the transaction that retires one or more proof recordings. */
export function retireChatSendsForRecording(recordingId: string, filePaths: string[]) {
  const timestamp = nowIso()
  const normalized = new Set(filePaths.map(normalizeFileAccessPath))
  const jobs = db().prepare<ChatSendRow>(`
    SELECT * FROM recording_chat_sends
    WHERE status IN ('pending', 'prepared', 'failed')
      AND (recording_id = @recordingId OR EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(attachment_file_paths) THEN attachment_file_paths ELSE '[]' END)
        WHERE ltrim(replace(CASE WHEN type = 'object' THEN json_extract(value, '$.filePath') END, char(92), '/'), '/')
          IN (SELECT value FROM json_each(@filePaths))
      ))
  `).all({ recordingId, filePaths: JSON.stringify([...normalized]) })
  for (const job of jobs) {
    const state = mapChatSend(job).deliveryState
    if (state) throw new Error('Selesaikan pemeriksaan kirim bukti ini di Webchat sebelum mengganti atau menghapus rekamannya.')
    if (job.recording_id === recordingId) {
      db().prepare(`
        UPDATE recording_chat_sends SET status = 'cancelled', claim_token = NULL, claim_expires_at = NULL,
          error_message = 'Bukti diganti atau dihapus.', updated_at = ?
        WHERE id = ?
      `).run(timestamp, job.id)
      continue
    }
    const confirmed = new Set(confirmedPaths(job).map(normalizeFileAccessPath))
    const attachments = parseAttachments(job.attachment_file_paths, job.video_file_path).filter((file) => {
      const filePath = normalizeFileAccessPath(file.filePath)
      return !normalized.has(filePath) || confirmed.has(filePath)
    })
    db().prepare(`
      UPDATE recording_chat_sends SET attachment_file_paths = ?, claim_token = NULL, claim_expires_at = NULL, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(attachments), timestamp, job.id)
  }
}

export function listRecentChatSends(limit = 20, apiBaseUrl = '') {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)))
  const rows = db()
    .prepare(
      `SELECT id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path,
              attachment_file_paths, status, attempts, message_template, error_message, message_sent_at, claim_token, claim_expires_at, sending_attachment_path, confirmed_attachment_paths, prepared_at, sent_at, created_at, updated_at
       FROM recording_chat_sends
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(safeLimit) as ChatSendRow[]

  return rows.map((row) => mapChatSend(row, apiBaseUrl))
}

export function listChatSendsByRecordingIds(recordingIds: string[], apiBaseUrl = '') {
  const normalizedIds = recordingIds.map((id) => id.trim()).filter(Boolean)
  if (normalizedIds.length === 0) {
    return [] as RecordingChatSend[]
  }

  const placeholders = normalizedIds.map(() => '?').join(',')
  const rows = db()
    .prepare(
      `SELECT id, recording_id, order_id, resi_number, order_number, buyer_username, task_type, video_file_path,
              attachment_file_paths, status, attempts, message_template, error_message, message_sent_at, claim_token, claim_expires_at, sending_attachment_path, confirmed_attachment_paths, prepared_at, sent_at, created_at, updated_at
       FROM recording_chat_sends
        WHERE recording_id IN (${placeholders})
           OR lower(resi_number) IN (
             SELECT lower(resi_number)
             FROM recordings
             WHERE id IN (${placeholders})
           )`,
    )
    .all(...normalizedIds, ...normalizedIds) as ChatSendRow[]

  return rows.map((row) => mapChatSend(row, apiBaseUrl))
}

export function getChatSendStats() {
  const rows = db()
    .prepare(
      `SELECT status, COUNT(*) AS count
       FROM (
         SELECT CASE WHEN (${EXHAUSTED_PENDING_SQL}) OR ${UNCONFIRMED_JOB_SQL} THEN 'failed' ELSE status END AS status
         FROM recording_chat_sends
       )
       GROUP BY status`,
    )
    .all(MAX_FAILED_ATTEMPTS, nowIso()) as Array<{ status: ChatSendStatus; count: number }>
  const sentToday = db()
    .prepare(`SELECT COUNT(*) AS count FROM recording_chat_sends WHERE status = 'sent' AND date(sent_at, 'localtime') = date('now', 'localtime')`)
    .get() as { count: number }
  const failedToday = db()
    .prepare(
      `SELECT COUNT(*) AS count FROM recording_chat_sends
       WHERE (status IN ('failed', 'cancelled') OR (${EXHAUSTED_PENDING_SQL}) OR ${UNCONFIRMED_JOB_SQL})
         AND date(updated_at, 'localtime') = date('now', 'localtime')`,
    )
    .get(MAX_FAILED_ATTEMPTS, nowIso()) as { count: number }
  const latest = db()
    .prepare(`SELECT updated_at FROM recording_chat_sends ORDER BY updated_at DESC LIMIT 1`)
    .get() as { updated_at: string } | undefined
  const counts = { pending: 0, prepared: 0, sent: 0, failed: 0, cancelled: 0 } satisfies Record<ChatSendStatus, number>

  for (const row of rows) {
    counts[row.status] = row.count ?? 0
  }

  return {
    counts,
    sentToday: sentToday.count ?? 0,
    failedOrCancelledToday: failedToday.count ?? 0,
    latestUpdatedAt: latest?.updated_at ?? null,
  }
}

export function updateChatSendStatus(
  id: string,
  status: Exclude<ChatSendStatus, 'pending'>,
  errorMessage?: string | null,
  options: { messageSent?: boolean } = {},
) {
  const row = getChatSendRow(id)
  if (!row) {
    throw new Error('Job kirim chat tidak ditemukan.')
  }
  if (row.status === 'sent') return mapChatSend(row)
  if (row.claim_token || row.sending_attachment_path) throw new Error('Job harus diperbarui oleh worker yang memiliki klaim.')

  const timestamp = nowIso()
  const nextAttempts = status === 'failed' ? row.attempts + 1 : row.attempts
  db().prepare(
    `UPDATE recording_chat_sends
     SET status = ?,
         attempts = ?,
          error_message = ?,
         message_sent_at = CASE WHEN ? = 1 OR ? = 'sent' THEN COALESCE(message_sent_at, ?) ELSE message_sent_at END,
         prepared_at = CASE WHEN ? IN ('prepared', 'sent') THEN COALESCE(prepared_at, ?) ELSE prepared_at END,
         sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    status,
    nextAttempts,
    status === 'failed' || status === 'cancelled' ? normalizeOptionalString(errorMessage) ?? 'Extension gagal menyiapkan chat.' : null,
    options.messageSent === true ? 1 : 0,
    status,
    timestamp,
    status,
    timestamp,
    status,
    timestamp,
    timestamp,
    id,
  )

  const updated = getChatSendRow(id)
  if (!updated) {
    throw new Error('Job kirim chat tidak ditemukan.')
  }

  broadcastBackendEvent('chat-sends-updated', { id: updated.id, status: updated.status })
  return mapChatSend(updated)
}

export function retryChatSend(id: string) {
  const recordingChatSendId = id.trim()
  const row = getChatSendRow(recordingChatSendId)
  if (!row) {
    throw new Error('Job kirim chat tidak ditemukan.')
  }
  if (mapChatSend(row).deliveryState) throw new Error('Periksa Webchat sebelum mengantrekan ulang job ini.')

  const timestamp = nowIso()
  const result = db().prepare(
    `UPDATE recording_chat_sends
     SET status = 'pending',
         attempts = 0,
         error_message = NULL,
         prepared_at = NULL,
         sent_at = NULL,
         updated_at = ?
     WHERE id = ? AND (status IN ('failed', 'cancelled') OR (${EXHAUSTED_PENDING_SQL}))
       AND COALESCE(claim_expires_at, '') <= ? AND sending_attachment_path IS NULL
       AND EXISTS (SELECT 1 FROM recordings WHERE id = recording_chat_sends.recording_id AND status = 'completed')`,
  ).run(timestamp, recordingChatSendId, MAX_FAILED_ATTEMPTS, timestamp)
  if (!result.changes) {
    throw new Error('Hanya job chat gagal, dibatalkan, atau yang mencapai batas percobaan yang bisa di-retry.')
  }

  const updated = getChatSendRow(recordingChatSendId)
  if (!updated) {
    throw new Error('Job kirim chat tidak ditemukan.')
  }

  broadcastBackendEvent('chat-sends-updated', { id: updated.id, status: updated.status })
  return mapChatSend(updated)
}
