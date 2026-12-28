import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import { getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging';
import { app, db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  DevicePlatform,
  NotificationDeviceRecord,
  NotificationRecord,
  PushDeliveryStatus,
  PushEnvironmentInfo,
} from '../types/notification';

const DEVICE_STORAGE_KEY = 'credicontrol_push_device_id';

export function getVapidKey(): string {
  const key = import.meta.env.VITE_FIREBASE_VAPID_KEY;
  return typeof key === 'string' ? key.trim() : '';
}

function getNavigatorInfo(): {
  isIOS: boolean;
  isAndroid: boolean;
  isStandalonePwa: boolean;
  userAgent: string;
} {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { isIOS: false, isAndroid: false, isStandalonePwa: false, userAgent: '' };
  }
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const navWithStandalone = navigator as Navigator & { standalone?: boolean };
  const isStandalonePwa =
    Boolean(navWithStandalone.standalone) ||
    window.matchMedia?.('(display-mode: standalone)').matches === true;

  return { isIOS, isAndroid, isStandalonePwa, userAgent: ua.slice(0, 290) };
}

export function detectDevicePlatform(): DevicePlatform {
  const { isIOS, isAndroid } = getNavigatorInfo();
  if (isIOS) return 'ios';
  if (isAndroid) return 'android';
  return 'web';
}

export function getDefaultDeviceLabel(): string {
  const { isIOS, isAndroid, isStandalonePwa, userAgent } = getNavigatorInfo();
  if (isIOS) return isStandalonePwa ? 'iPhone / iPad (PWA)' : 'iPhone / iPad (Safari)';
  if (isAndroid) return isStandalonePwa ? 'Android (App instalada)' : 'Android (Navegador)';
  if (/Edg\//i.test(userAgent)) return 'Computadora (Edge)';
  if (/Chrome\//i.test(userAgent)) return 'Computadora (Chrome)';
  if (/Firefox\//i.test(userAgent)) return 'Computadora (Firefox)';
  if (/Safari\//i.test(userAgent)) return 'Computadora (Safari)';
  return 'Navegador web';
}

function getOrCreateLocalDeviceId(): string {
  if (typeof window === 'undefined') return 'dev_web_server';
  try {
    const existing = window.localStorage.getItem(DEVICE_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{6,64}$/.test(existing)) return existing;
    const rand = Math.random().toString(36).slice(2, 10);
    const created = `dev_${detectDevicePlatform()}_${Date.now().toString(36)}_${rand}`;
    window.localStorage.setItem(DEVICE_STORAGE_KEY, created);
    return created;
  } catch {
    return `dev_${detectDevicePlatform()}_${Date.now().toString(36)}`;
  }
}

export function getCurrentLocalDeviceId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(DEVICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function detectPushEnvironment(): PushEnvironmentInfo {
  const notificationApiAvailable = typeof window !== 'undefined' && 'Notification' in window;
  const serviceWorkerSupported = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  const pushManagerSupported = typeof window !== 'undefined' && 'PushManager' in window;
  const permission: NotificationPermission | 'unsupported' = notificationApiAvailable
    ? Notification.permission
    : 'unsupported';
  const { isIOS, isAndroid, isStandalonePwa } = getNavigatorInfo();
  const hasVapidKey = getVapidKey().length >= 20;
  const iosRequiresInstall = isIOS && !isStandalonePwa;

  let statusMessage = '';
  let canRequestPush = false;

  if (iosRequiresInstall) {
    statusMessage =
      'En iPhone/iPad (iOS 16.4+), primero debes instalar CrediControl desde Compartir → Añadir a pantalla de inicio para recibir notificaciones push.';
  } else if (!notificationApiAvailable || !serviceWorkerSupported || !pushManagerSupported) {
    statusMessage =
      'Este navegador no ofrece soporte completo para notificaciones push en segundo plano. Las alertas internas del centro de notificaciones siguen funcionando.';
  } else if (!hasVapidKey) {
    statusMessage =
      'Falta configurar la clave pública Web Push (VITE_FIREBASE_VAPID_KEY) en el entorno. Las alertas internas funcionan, pero no se ha registrado ningún envío push real.';
  } else if (permission === 'denied') {
    statusMessage =
      'El permiso de notificaciones está bloqueado en este navegador. Habilítalo desde la configuración del sitio para activar alertas push.';
  } else {
    canRequestPush = true;
    statusMessage =
      permission === 'granted'
        ? 'Permiso concedido y clave VAPID detectada. Puedes vincular este dispositivo para recibir notificaciones push desde Cloud Functions.'
        : 'Listo para solicitar permiso de notificaciones push en este dispositivo.';
  }

  return {
    notificationApiAvailable,
    serviceWorkerSupported,
    pushManagerSupported,
    permission,
    isIOS,
    isAndroid,
    isStandalonePwa,
    hasVapidKey,
    iosRequiresInstall,
    canRequestPush,
    statusMessage,
  };
}

export interface RegisterPushResult {
  ok: boolean;
  device?: NotificationDeviceRecord;
  error?: string;
}

/**
 * Registers the current browser/device for Firebase Cloud Messaging push delivery.
 * Strictly refuses to fabricate a token or claim success if permission, VAPID key,
 * or iOS PWA standalone mode is missing.
 */
export async function registerCurrentDeviceForPush(
  userId: string,
  customLabel?: string,
): Promise<RegisterPushResult> {
  const env = detectPushEnvironment();
  if (env.iosRequiresInstall) {
    return { ok: false, error: env.statusMessage };
  }
  if (!env.notificationApiAvailable || !env.serviceWorkerSupported || !env.pushManagerSupported) {
    return { ok: false, error: env.statusMessage };
  }
  if (!env.hasVapidKey) {
    return { ok: false, error: env.statusMessage };
  }

  const supported = await isSupported().catch(() => false);
  if (!supported) {
    return {
      ok: false,
      error: 'Firebase Cloud Messaging no es compatible con este navegador.',
    };
  }

  const permission =
    Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();

  if (permission !== 'granted') {
    return {
      ok: false,
      error:
        permission === 'denied'
          ? 'Permiso de notificaciones denegado por el usuario.'
          : 'No se concedió permiso para recibir notificaciones.',
    };
  }

  const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js', {
    scope: '/',
  });
  await navigator.serviceWorker.ready;

  const messaging = getMessaging(app);
  const token = await getToken(messaging, {
    vapidKey: getVapidKey(),
    serviceWorkerRegistration: registration,
  });

  if (!token || token.length < 16) {
    return {
      ok: false,
      error: 'No se pudo obtener un token FCM válido para este dispositivo.',
    };
  }

  const deviceId = getOrCreateLocalDeviceId();
  const { userAgent, isStandalonePwa } = getNavigatorInfo();
  const platform = detectDevicePlatform();
  const deviceLabel = (customLabel?.trim() || getDefaultDeviceLabel()).slice(0, 80);
  const lastSeenAt = new Date().toISOString();
  const path = `users/${userId}/notificationDevices/${deviceId}`;

  try {
    await setDoc(doc(db, `users/${userId}/notificationDevices`, deviceId), {
      ownerId: userId,
      token,
      platform,
      deviceLabel,
      userAgent,
      isStandalonePwa,
      active: true,
      lastSeenAt,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    // Handle existing device update case (preserving createdAt rule)
    try {
      await updateDoc(doc(db, `users/${userId}/notificationDevices`, deviceId), {
        token,
        platform,
        deviceLabel,
        userAgent,
        isStandalonePwa,
        active: true,
        lastSeenAt,
        updatedAt: serverTimestamp(),
      });
    } catch {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
  }

  return {
    ok: true,
    device: {
      id: deviceId,
      ownerId: userId,
      token,
      platform,
      deviceLabel,
      userAgent,
      isStandalonePwa,
      active: true,
      lastSeenAt,
    },
  };
}

export async function removeNotificationDevice(userId: string, deviceId: string): Promise<void> {
  const path = `users/${userId}/notificationDevices/${deviceId}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/notificationDevices`, deviceId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export interface ForegroundPushPayload {
  title: string;
  body: string;
  actionRoute?: string;
}

export function subscribeToForegroundPushMessages(
  onPayload: (payload: ForegroundPushPayload) => void,
): Unsubscribe {
  let active = true;
  let unsubscribeFn: Unsubscribe | null = null;

  void isSupported()
    .then((supported) => {
      if (!active || !supported || !getVapidKey()) return;
      const messaging = getMessaging(app);
      unsubscribeFn = onMessage(messaging, (message) => {
        const title = message.notification?.title || message.data?.title || 'CrediControl';
        const body = message.notification?.body || message.data?.body || '';
        const actionRoute = message.data?.actionRoute;
        if (body) onPayload({ title, body, actionRoute });
      });
    })
    .catch(() => {
      // Messaging unavailable in this environment; silent fallback to in-app alerts
    });

  return () => {
    active = false;
    if (unsubscribeFn) unsubscribeFn();
  };
}

export function mapFirestoreNotificationToModel(
  id: string,
  raw: Record<string, unknown>,
): NotificationRecord {
  const toIsoOrNull = (v: unknown): string | undefined => {
    if (!v) return undefined;
    if (typeof v === 'string') return v;
    if (typeof v === 'object' && v !== null && 'toDate' in v && typeof (v as { toDate: () => Date }).toDate === 'function') {
      return (v as { toDate: () => Date }).toDate().toISOString();
    }
    return undefined;
  };

  return {
    id,
    ownerId: String(raw.ownerId ?? ''),
    dedupeKey: String(raw.dedupeKey ?? id),
    type: raw.type as NotificationRecord['type'],
    severity: raw.severity as NotificationRecord['severity'],
    title: String(raw.title ?? ''),
    message: String(raw.message ?? ''),
    entityType: raw.entityType as NotificationRecord['entityType'],
    entityId: String(raw.entityId ?? ''),
    period: String(raw.period ?? ''),
    referenceDate: String(raw.referenceDate ?? ''),
    currency: raw.currency === 'USD' || raw.currency === 'DOP' ? raw.currency : undefined,
    actionRoute: String(raw.actionRoute ?? '/notificaciones'),
    read: Boolean(raw.read),
    readAt: typeof raw.readAt === 'string' ? raw.readAt : null,
    source: raw.source === 'cloud_function' ? 'cloud_function' : 'client_preview',
    pushStatus: (raw.pushStatus as PushDeliveryStatus) || 'not_requested',
    pushDetail: typeof raw.pushDetail === 'string' ? raw.pushDetail : undefined,
    createdAt: toIsoOrNull(raw.createdAt),
    updatedAt: toIsoOrNull(raw.updatedAt),
  };
}

export function mapFirestoreDeviceToModel(
  id: string,
  raw: Record<string, unknown>,
): NotificationDeviceRecord {
  return {
    id,
    ownerId: String(raw.ownerId ?? ''),
    token: String(raw.token ?? ''),
    platform:
      raw.platform === 'ios' || raw.platform === 'android' ? raw.platform : 'web',
    deviceLabel: String(raw.deviceLabel ?? 'Dispositivo'),
    userAgent: String(raw.userAgent ?? ''),
    isStandalonePwa: Boolean(raw.isStandalonePwa),
    active: raw.active !== false,
    lastSeenAt: String(raw.lastSeenAt ?? ''),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export function subscribeToNotifications(
  userId: string,
  onData: (items: NotificationRecord[]) => void,
): Unsubscribe {
  const path = `users/${userId}/notifications`;
  return onSnapshot(
    query(collection(db, path), where('ownerId', '==', userId), limit(200)),
    (snap) => {
      const mapped = snap.docs.map((d) =>
        mapFirestoreNotificationToModel(d.id, d.data() as Record<string, unknown>),
      );
      mapped.sort((a, b) => {
        const ta = typeof a.createdAt === 'string' ? a.createdAt : a.referenceDate;
        const tb = typeof b.createdAt === 'string' ? b.createdAt : b.referenceDate;
        return tb.localeCompare(ta);
      });
      onData(mapped);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

export function subscribeToNotificationDevices(
  userId: string,
  onData: (items: NotificationDeviceRecord[]) => void,
): Unsubscribe {
  const path = `users/${userId}/notificationDevices`;
  return onSnapshot(
    query(collection(db, path), where('ownerId', '==', userId), limit(25)),
    (snap) => {
      const mapped = snap.docs.map((d) =>
        mapFirestoreDeviceToModel(d.id, d.data() as Record<string, unknown>),
      );
      mapped.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
      onData(mapped);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path),
  );
}

/**
 * Persists newly detected alerts as client_preview records in Firestore,
 * strictly skipping any deterministic ID that already exists so duplicates never occur.
 * Never claims pushStatus === 'sent'.
 */
export async function syncClientPreviewAlerts(
  userId: string,
  candidates: NotificationRecord[],
  existingIds: Set<string>,
  pushStatus: Exclude<PushDeliveryStatus, 'sent' | 'failed'>,
  pushDetail?: string,
): Promise<number> {
  const toCreate = candidates.filter((a) => !existingIds.has(a.id));
  if (toCreate.length === 0) return 0;

  const path = `users/${userId}/notifications`;
  try {
    const batch = writeBatch(db);
    for (const alert of toCreate.slice(0, 50)) {
      const docRef = doc(db, path, alert.id);
      const payload: Record<string, unknown> = {
        ownerId: userId,
        dedupeKey: alert.dedupeKey,
        type: alert.type,
        severity: alert.severity,
        title: alert.title.slice(0, 140),
        message: alert.message.slice(0, 500),
        entityType: alert.entityType,
        entityId: alert.entityId,
        period: alert.period,
        referenceDate: alert.referenceDate,
        actionRoute: alert.actionRoute,
        read: false,
        readAt: null,
        source: 'client_preview',
        pushStatus,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (alert.currency) payload.currency = alert.currency;
      if (pushDetail) payload.pushDetail = pushDetail.slice(0, 240);
      batch.set(docRef, payload);
    }
    await batch.commit();
    return Math.min(toCreate.length, 50);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function markNotificationReadDoc(
  userId: string,
  notificationId: string,
  read: boolean,
): Promise<void> {
  const path = `users/${userId}/notifications/${notificationId}`;
  try {
    await updateDoc(doc(db, `users/${userId}/notifications`, notificationId), {
      read,
      readAt: read ? new Date().toISOString() : null,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function markAllNotificationsReadDocs(
  userId: string,
  notificationIds: string[],
): Promise<void> {
  if (notificationIds.length === 0) return;
  const path = `users/${userId}/notifications`;
  const nowIso = new Date().toISOString();
  try {
    const batch = writeBatch(db);
    for (const id of notificationIds.slice(0, 200)) {
      batch.update(doc(db, path, id), {
        read: true,
        readAt: nowIso,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteNotificationDoc(
  userId: string,
  notificationId: string,
): Promise<void> {
  const path = `users/${userId}/notifications/${notificationId}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/notifications`, notificationId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
