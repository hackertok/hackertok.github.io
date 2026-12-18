export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  PUSH_QUEUE: Queue<PushQueueMessage>;
  VAPID_PRIVATE_KEY: string;
  ALLOWED_ORIGIN: string;
  VAPID_SUBJECT: string;
  SCORE_THRESHOLD?: string;
  MAX_SUBSCRIPTIONS?: string;
  ALLOW_LOCALHOST?: string;
  SUBSCRIBE_RATE_LIMIT?: RateLimitBinding;
  VERIFY_RATE_LIMIT?: RateLimitBinding;
}

export interface StoredSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface VerifiedStory {
  id: number;
  title: string;
  score: number;
  url?: string;
  commentCount: number;
}

export interface QueuedStoryNotification {
  id: number;
  title: string;
  body: string;
}

export interface PushQueueMessage {
  subscription: StoredSubscription;
  story: QueuedStoryNotification;
}

export interface DeclarativePushNotification {
  title: string;
  body: string;
  navigate: string;
  icon: string;
  badge: string;
  tag: string;
  data: {
    url: string;
  };
}

export interface DeclarativePushPayload {
  web_push: 8030;
  notification: DeclarativePushNotification;
}

export interface SubscribeBody {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface UnsubscribeBody {
  endpoint: string;
  auth: string;
}
