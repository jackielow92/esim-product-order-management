/** Runtime configuration from environment variables (see .env.example). */
export interface AppConfig {
  port: number;
  defaultFxUsdMyr: number;
  defaultMarkup: number;
  providerMode: 'mock' | 'http';
  providerBaseUrl: string;
  providerAccountId: string;
  providerSecret: string;
  providerWebhookSecret: string;
  channelMode: 'stub' | 'live';
  shopee: { partnerId: string; partnerKey: string; shopId: string; accessToken: string; host: string };
  lazada: { appKey: string; appSecret: string; accessToken: string; host: string };
  adminApiKey: string | null;
  workersEnabled: boolean;
  /** Fee rates used to *estimate* channel revenue until the real settlement is imported. */
  estimatedFeeRate: { WEBSITE: number; SHOPEE: number; LAZADA: number };
  /** New purchase attempts (new idempotency key) after a provider-confirmed failure. */
  maxPurchaseAttempts: number;
}

const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: num(env.PORT, 3000),
    defaultFxUsdMyr: num(env.DEFAULT_FX_USD_MYR, 4.0),
    defaultMarkup: num(env.DEFAULT_MARKUP, 1.5),
    providerMode: env.PROVIDER_MODE === 'http' ? 'http' : 'mock',
    providerBaseUrl: env.PROVIDER_BASE_URL ?? 'https://provider.example.com/openapi',
    providerAccountId: env.PROVIDER_ACCOUNT_ID ?? 'CHANNEL_001',
    providerSecret: env.PROVIDER_SECRET ?? 'change-me',
    providerWebhookSecret: env.PROVIDER_WEBHOOK_SECRET ?? 'change-me',
    channelMode: env.CHANNEL_MODE === 'live' ? 'live' : 'stub',
    shopee: {
      partnerId: env.SHOPEE_PARTNER_ID ?? '0',
      partnerKey: env.SHOPEE_PARTNER_KEY ?? 'change-me',
      shopId: env.SHOPEE_SHOP_ID ?? '0',
      accessToken: env.SHOPEE_ACCESS_TOKEN ?? 'change-me',
      host: env.SHOPEE_HOST ?? 'https://partner.shopeemobile.com',
    },
    lazada: {
      appKey: env.LAZADA_APP_KEY ?? '0',
      appSecret: env.LAZADA_APP_SECRET ?? 'change-me',
      accessToken: env.LAZADA_ACCESS_TOKEN ?? 'change-me',
      host: env.LAZADA_HOST ?? 'https://api.lazada.com.my/rest',
    },
    adminApiKey: env.ADMIN_API_KEY || null,
    workersEnabled: env.WORKERS_ENABLED !== 'false',
    estimatedFeeRate: {
      WEBSITE: num(env.EST_FEE_RATE_WEBSITE, 0.03),
      SHOPEE: num(env.EST_FEE_RATE_SHOPEE, 0.15),
      LAZADA: num(env.EST_FEE_RATE_LAZADA, 0.12),
    },
    maxPurchaseAttempts: num(env.MAX_PURCHASE_ATTEMPTS, 3),
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
