import jwt from 'jsonwebtoken';
import { formatWhatsAppNumber } from './smsService';

const WHATSAPP_JWT_SECRET =
  process.env.JWT_SECRET || 'your_jwt_secret_key_here_change_in_production';

export interface SharedReportCardTokenPayload {
  type: 'whatsapp_report_card';
  branchId: number;
  studentId: number;
  classId: number;
  sectionId: number;
  sessionId: number;
  termId: number;
  stage: string;
  rankingType?: string;
  rankingLimit?: number;
}

export interface SendReportCardWhatsAppParams {
  recipientPhoneRaw: string | null | undefined;
  parentName?: string | null;
  studentName: string;
  schoolName: string;
  className: string;
  termLabel: string;
  stageLabel: string;
  overallAverage?: number | null;
  pdfBuffer: Buffer;
  filename: string;
  sharedPdfUrl: string;
}

export interface SendReportCardWhatsAppResult {
  mode: 'api' | 'wa_link';
  provider: 'meta_cloud' | 'wa_me';
  recipientPhone: string;
  waUrl?: string;
  shareUrl: string;
  messageText: string;
  captionText: string;
  filename: string;
  pdfBase64?: string;
  providerMessageId?: string | null;
}

function isLocalhostUrl(rawUrl?: string | null): boolean {
  if (!rawUrl) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(rawUrl.trim());
}

export function buildSharedReportCardToken(
  payload: Omit<SharedReportCardTokenPayload, 'type'>,
  expiresIn: string = '30d'
): string {
  return jwt.sign(
    {
      ...payload,
      type: 'whatsapp_report_card',
    },
    WHATSAPP_JWT_SECRET,
    { expiresIn } as jwt.SignOptions
  );
}

export function verifySharedReportCardToken(
  token: string
): SharedReportCardTokenPayload | null {
  try {
    const decoded = jwt.verify(token, WHATSAPP_JWT_SECRET) as SharedReportCardTokenPayload;
    if (!decoded || decoded.type !== 'whatsapp_report_card') return null;
    return decoded;
  } catch {
    return null;
  }
}

export function buildReportCardWhatsAppMessage(params: {
  parentName?: string | null;
  studentName: string;
  schoolName: string;
  className: string;
  termLabel: string;
  stageLabel: string;
  overallAverage?: number | null;
  sharedPdfUrl?: string;
}): string {
  const greeting = params.parentName ? `Dear ${params.parentName},` : 'Dear Parent/Guardian,';
  const avgLine =
    typeof params.overallAverage === 'number' && !Number.isNaN(params.overallAverage)
      ? `\nOverall Average: ${params.overallAverage}%`
      : '';
  const linkSection = params.sharedPdfUrl
    ? `\n\nDownload official PDF report card:\n${params.sharedPdfUrl}`
    : '';

  return (
    `${greeting}\n\n` +
    `Please find attached the official ${params.stageLabel} report card PDF for *${params.studentName}* (${params.className} • ${params.termLabel}) from *${params.schoolName}*.${avgLine}` +
    `${linkSection}\n\nThank you.`
  );
}

async function uploadMediaToMetaCloud(params: {
  phoneNumberId: string;
  accessToken: string;
  apiVersion: string;
  pdfBuffer: Buffer;
  filename: string;
}): Promise<string> {
  const form = new FormData();
  const blob = new Blob([new Uint8Array(params.pdfBuffer)], { type: 'application/pdf' });
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'application/pdf');
  form.append('file', blob, params.filename);

  const res = await fetch(
    `https://graph.facebook.com/${params.apiVersion}/${params.phoneNumberId}/media`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
      },
      body: form,
    }
  );

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.id) {
    throw new Error(data?.error?.message || `Meta media upload failed (${res.status}).`);
  }
  return String(data.id);
}

/**
 * Dispatches a compiled student report card to the linked parent's WhatsApp number.
 * Uses Meta WhatsApp Cloud API directly with PDF attachment when configured,
 * otherwise returns a pre-filled https://wa.me link containing the signed PDF download URL.
 */
export async function sendReportCardViaWhatsApp(
  params: SendReportCardWhatsAppParams
): Promise<SendReportCardWhatsAppResult> {
  const digits = formatWhatsAppNumber(params.recipientPhoneRaw);
  if (!digits) {
    throw new Error('Parent WhatsApp/phone number is missing or invalid.');
  }

  const caption = buildReportCardWhatsAppMessage({
    parentName: params.parentName,
    studentName: params.studentName,
    schoolName: params.schoolName,
    className: params.className,
    termLabel: params.termLabel,
    stageLabel: params.stageLabel,
    overallAverage: params.overallAverage,
  });

  const publicShareUrl = !isLocalhostUrl(params.sharedPdfUrl)
    ? params.sharedPdfUrl
    : undefined;

  const fullShareText = buildReportCardWhatsAppMessage({
    parentName: params.parentName,
    studentName: params.studentName,
    schoolName: params.schoolName,
    className: params.className,
    termLabel: params.termLabel,
    stageLabel: params.stageLabel,
    overallAverage: params.overallAverage,
    sharedPdfUrl: publicShareUrl,
  });

  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const apiVersion = process.env.WHATSAPP_API_VERSION?.trim() || 'v21.0';

  if (accessToken && phoneNumberId) {
    try {
      const mediaId = await uploadMediaToMetaCloud({
        phoneNumberId,
        accessToken,
        apiVersion,
        pdfBuffer: params.pdfBuffer,
        filename: params.filename,
      });

      const sendRes = await fetch(
        `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: digits,
            type: 'document',
            document: {
              id: mediaId,
              caption,
              filename: params.filename,
            },
          }),
        }
      );

      const sendJson: any = await sendRes.json().catch(() => ({}));
      if (sendRes.ok && Array.isArray(sendJson?.messages) && sendJson.messages[0]?.id) {
        return {
          mode: 'api',
          provider: 'meta_cloud',
          recipientPhone: `+${digits}`,
          shareUrl: params.sharedPdfUrl,
          messageText: caption,
          captionText: caption,
          filename: params.filename,
          providerMessageId: String(sendJson.messages[0].id),
        };
      }
      console.warn('[WHATSAPP] Meta API send fell back to wa.me link:', sendJson?.error?.message || sendRes.status);
    } catch (err: any) {
      console.warn('[WHATSAPP] Meta Cloud API warning (falling back to wa.me link):', err?.message || err);
    }
  }

  return {
    mode: 'wa_link',
    provider: 'wa_me',
    recipientPhone: `+${digits}`,
    waUrl: `https://wa.me/${digits}?text=${encodeURIComponent(fullShareText)}`,
    shareUrl: params.sharedPdfUrl,
    messageText: fullShareText,
    captionText: caption,
    filename: params.filename,
    pdfBase64: params.pdfBuffer.toString('base64'),
  };
}

