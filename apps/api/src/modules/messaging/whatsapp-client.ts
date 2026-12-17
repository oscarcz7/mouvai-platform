/** Graph API version used for outbound calls (docs/integrations/whatsapp.md). */
export const WA_GRAPH_VERSION = process.env['WA_GRAPH_VERSION'] ?? 'v27.0';

export const WHATSAPP_SENDER = Symbol('WHATSAPP_SENDER');

export interface WhatsAppTextMessage {
  /** Business phone number id of the building (tenants.whatsapp_phone_number_id). */
  phoneNumberId: string;
  /** Recipient wa_id (digits only, as Meta sends it). */
  to: string;
  body: string;
}

export interface WhatsAppImageMessage {
  phoneNumberId: string;
  to: string;
  /** Media id returned by uploadImage. */
  mediaId: string;
  caption?: string;
}

export interface WhatsAppInteractiveButtonsMessage {
  phoneNumberId: string;
  to: string;
  body: string;
  /** Up to 3 reply buttons (WhatsApp Cloud API limit; titles max 20 chars). */
  buttons: Array<{ id: string; title: string }>;
}

export interface WhatsAppInteractiveListMessage {
  phoneNumberId: string;
  to: string;
  body: string;
  buttonText: string;
  sections: Array<{
    title: string;
    rows: Array<{ id: string; title: string; description?: string }>;
  }>;
}

export interface WhatsAppSender {
  /** Returns Meta's message id (wamid) for the outbound message. */
  sendText(message: WhatsAppTextMessage): Promise<string>;
  /** Uploads a PNG and returns its media id (valid for sending, not for storage). */
  uploadImage(phoneNumberId: string, png: Buffer): Promise<string>;
  sendImage(message: WhatsAppImageMessage): Promise<string>;
  /** Downloads an inbound media file (image) by its Meta id. */
  downloadMedia(mediaId: string): Promise<{ data: Buffer; mimeType: string }>;
  /** Sends a free-form interactive reply-buttons message inside the 24h customer service window. */
  sendInteractiveButtons?(message: WhatsAppInteractiveButtonsMessage): Promise<string>;
  /** Sends a free-form interactive list message inside the 24h customer service window. */
  sendInteractiveList?(message: WhatsAppInteractiveListMessage): Promise<string>;
}

export class WhatsAppApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'WhatsAppApiError';
  }
}

type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body?: string | FormData },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Cloud API client for text messages. Free-form text is only accepted inside the 24-hour
 * customer-service window that opens when the resident writes to the building's number.
 */
export class WhatsAppClient implements WhatsAppSender {
  constructor(
    private readonly accessToken: string | undefined,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {}

  async sendText({ phoneNumberId, to, body }: WhatsAppTextMessage): Promise<string> {
    return this.postMessage(phoneNumberId, {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body, preview_url: false },
    });
  }

  async uploadImage(phoneNumberId: string, png: Buffer): Promise<string> {
    const token = this.requireToken();
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', 'image/png');
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'pase-qr.png');
    const res = await this.fetchImpl(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const json = (await res.json().catch(() => ({}))) as { id?: string; error?: { code?: number; message?: string } };
    if (!res.ok || !json.id) {
      throw new WhatsAppApiError(res.status, json.error?.code, json.error?.message ?? `HTTP ${res.status}`);
    }
    return json.id;
  }

  async sendImage({ phoneNumberId, to, mediaId, caption }: WhatsAppImageMessage): Promise<string> {
    return this.postMessage(phoneNumberId, {
      messaging_product: 'whatsapp',
      to,
      type: 'image',
      image: { id: mediaId, ...(caption ? { caption } : {}) },
    });
  }

  async sendInteractiveButtons({ phoneNumberId, to, body, buttons }: WhatsAppInteractiveButtonsMessage): Promise<string> {
    return this.postMessage(phoneNumberId, {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body.slice(0, 1024) },
        action: {
          buttons: buttons.slice(0, 3).map((b) => ({
            type: 'reply',
            reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) },
          })),
        },
      },
    });
  }

  async sendInteractiveList({ phoneNumberId, to, body, buttonText, sections }: WhatsAppInteractiveListMessage): Promise<string> {
    return this.postMessage(phoneNumberId, {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: body.slice(0, 1024) },
        action: {
          button: buttonText.slice(0, 20),
          sections: sections.slice(0, 10).map((s) => ({
            title: s.title.slice(0, 24),
            rows: s.rows.slice(0, 10).map((r) => ({
              id: r.id.slice(0, 200),
              title: r.title.slice(0, 24),
              ...(r.description ? { description: r.description.slice(0, 72) } : {}),
            })),
          })),
        },
      },
    });
  }

  async downloadMedia(mediaId: string): Promise<{ data: Buffer; mimeType: string }> {
    const token = this.requireToken();
    const meta = await this.fetchImpl(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${mediaId}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const info = (await meta.json().catch(() => ({}))) as { url?: string; mime_type?: string; error?: { message?: string } };
    if (!meta.ok || !info.url) {
      throw new WhatsAppApiError(meta.status, undefined, info.error?.message ?? `HTTP ${meta.status}`);
    }
    const file = await this.fetchImpl(info.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!file.ok) throw new WhatsAppApiError(file.status, undefined, `HTTP ${file.status} al descargar el archivo`);
    const bytes = await (file as unknown as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer();
    return { data: Buffer.from(bytes), mimeType: info.mime_type ?? 'application/octet-stream' };
  }

  private requireToken(): string {
    if (!this.accessToken) throw new Error('WA_ACCESS_TOKEN no configurado');
    return this.accessToken;
  }

  private async postMessage(phoneNumberId: string, payload: Record<string, unknown>): Promise<string> {
    const token = this.requireToken();
    const res = await this.fetchImpl(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { code?: number; message?: string };
    };
    const id = json.messages?.[0]?.id;
    if (!res.ok || !id) {
      throw new WhatsAppApiError(res.status, json.error?.code, json.error?.message ?? `HTTP ${res.status}`);
    }
    return id;
  }
}
