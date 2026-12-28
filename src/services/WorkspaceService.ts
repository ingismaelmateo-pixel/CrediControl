import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  EXPENSE_CATEGORIES,
  type Currency,
  type ExpenseCategory,
} from '../types/finance';
import {
  DEFAULT_ROLE_PERMISSIONS,
  EXPENSE_RECURRENCES,
  GENERAL_EXPENSE_STATUSES,
  GENERAL_PAYMENT_METHODS,
  SYSTEM_USER_ROLES,
  TEAM_USER_STATUSES,
  type ExpenseRecurrence,
  type GeneralExpenseRecord,
  type GeneralExpenseStatus,
  type GeneralPaymentMethod,
  type SystemUserRole,
  type TeamUserRecord,
  type TeamUserStatus,
  type UserActivityKind,
  type UserActivityRecord,
  type UserPermissionSet,
} from '../types/workspace';
import { generateSafeId } from '../utils/finance';
import { buildUserInitials } from '../utils/usuariosView';

export interface SaveGeneralExpenseInput {
  id?: string;
  date: string;
  description: string;
  merchant: string;
  category: ExpenseCategory;
  amountMinor: number;
  currency: Currency;
  paymentMethod: GeneralPaymentMethod;
  cardId?: string;
  recurrence: ExpenseRecurrence;
  status: GeneralExpenseStatus;
  notes: string;
  attachmentName?: string;
  idempotencyKey?: string;
}

export interface SaveTeamUserInput {
  id?: string;
  name: string;
  email: string;
  role: SystemUserRole;
  status: TeamUserStatus;
  avatarColor: string;
  photoUrl?: string;
  permissions: UserPermissionSet;
  notes: string;
  isPrimaryOwner?: boolean;
}

export interface CreateUserActivityInput {
  actorName: string;
  actionLabel: string;
  kind: UserActivityKind;
  targetUserId?: string;
  timestampIso?: string;
}

function normalizePermissions(raw: unknown, role: SystemUserRole): UserPermissionSet {
  const defaults = DEFAULT_ROLE_PERMISSIONS[role];
  if (!raw || typeof raw !== 'object') return { ...defaults };
  const obj = raw as Record<string, unknown>;
  return {
    canRegisterExpenses:
      typeof obj.canRegisterExpenses === 'boolean'
        ? obj.canRegisterExpenses
        : defaults.canRegisterExpenses,
    canViewReports:
      typeof obj.canViewReports === 'boolean' ? obj.canViewReports : defaults.canViewReports,
    canManageBudgets:
      typeof obj.canManageBudgets === 'boolean'
        ? obj.canManageBudgets
        : defaults.canManageBudgets,
    canManageCards:
      typeof obj.canManageCards === 'boolean' ? obj.canManageCards : defaults.canManageCards,
    canManageUsers:
      typeof obj.canManageUsers === 'boolean' ? obj.canManageUsers : defaults.canManageUsers,
    canExportData:
      typeof obj.canExportData === 'boolean' ? obj.canExportData : defaults.canExportData,
  };
}

export function mapFirestoreGeneralExpenseToModel(
  id: string,
  data: Record<string, unknown>,
): GeneralExpenseRecord {
  const rawCat = String(data.category ?? 'Otros');
  const rawMethod = String(data.paymentMethod ?? 'Efectivo');
  const rawRec = String(data.recurrence ?? 'Único');
  const rawStatus = String(data.status ?? 'Pagado');

  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    date: String(data.date ?? ''),
    billingPeriod: String(data.billingPeriod ?? String(data.date ?? '').slice(0, 7)),
    description: String(data.description ?? ''),
    merchant: String(data.merchant ?? ''),
    category: EXPENSE_CATEGORIES.includes(rawCat as ExpenseCategory)
      ? (rawCat as ExpenseCategory)
      : 'Otros',
    amountMinor: Math.max(0, Math.round(Number(data.amount ?? 0))),
    currency: data.currency === 'USD' ? 'USD' : 'DOP',
    paymentMethod: GENERAL_PAYMENT_METHODS.includes(rawMethod as GeneralPaymentMethod)
      ? (rawMethod as GeneralPaymentMethod)
      : 'Efectivo',
    cardId: typeof data.cardId === 'string' && data.cardId ? data.cardId : undefined,
    recurrence: EXPENSE_RECURRENCES.includes(rawRec as ExpenseRecurrence)
      ? (rawRec as ExpenseRecurrence)
      : 'Único',
    status: GENERAL_EXPENSE_STATUSES.includes(rawStatus as GeneralExpenseStatus)
      ? (rawStatus as GeneralExpenseStatus)
      : 'Pagado',
    notes: String(data.notes ?? ''),
    attachmentName:
      typeof data.attachmentName === 'string' && data.attachmentName
        ? data.attachmentName
        : undefined,
    idempotencyKey: String(data.idempotencyKey ?? id),
    amountUnit: 'minor',
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function mapFirestoreTeamUserToModel(
  id: string,
  data: Record<string, unknown>,
): TeamUserRecord {
  const rawRole = String(data.role ?? 'Usuario');
  const role: SystemUserRole = SYSTEM_USER_ROLES.includes(rawRole as SystemUserRole)
    ? (rawRole as SystemUserRole)
    : 'Usuario';
  const rawStatus = String(data.status ?? 'Activo');
  const status: TeamUserStatus = TEAM_USER_STATUSES.includes(rawStatus as TeamUserStatus)
    ? (rawStatus as TeamUserStatus)
    : 'Activo';
  const name = String(data.name ?? 'Usuario');

  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    name,
    email: String(data.email ?? ''),
    role,
    status,
    avatarColor:
      typeof data.avatarColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(data.avatarColor)
        ? data.avatarColor
        : '#0D54B5',
    avatarInitials:
      typeof data.avatarInitials === 'string' && data.avatarInitials
        ? data.avatarInitials
        : buildUserInitials(name),
    photoUrl:
      typeof data.photoUrl === 'string' && data.photoUrl ? data.photoUrl : undefined,
    permissions: normalizePermissions(data.permissions, role),
    lastActiveAt: String(data.lastActiveAt ?? new Date().toISOString()),
    notes: String(data.notes ?? ''),
    isPrimaryOwner: Boolean(data.isPrimaryOwner),
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function mapFirestoreUserActivityToModel(
  id: string,
  data: Record<string, unknown>,
): UserActivityRecord {
  return {
    id,
    ownerId: String(data.ownerId ?? ''),
    actorName: String(data.actorName ?? ''),
    actionLabel: String(data.actionLabel ?? ''),
    kind: (data.kind as UserActivityKind) ?? 'session',
    targetUserId:
      typeof data.targetUserId === 'string' && data.targetUserId ? data.targetUserId : undefined,
    timestampIso: String(data.timestampIso ?? new Date().toISOString()),
    createdAt: data.createdAt,
  };
}

export function subscribeToWorkspaceCollections(
  userId: string,
  callbacks: {
    onGeneralExpenses: (items: GeneralExpenseRecord[]) => void;
    onTeamUsers: (items: TeamUserRecord[]) => void;
    onUserActivities: (items: UserActivityRecord[]) => void;
  },
): Unsubscribe {
  const expensesPath = `users/${userId}/generalExpenses`;
  const usersPath = `users/${userId}/teamUsers`;
  const activitiesPath = `users/${userId}/userActivities`;
  const ownerConstraint = where('ownerId', '==', userId);

  const unsubs: Unsubscribe[] = [
    onSnapshot(
      query(collection(db, expensesPath), ownerConstraint, limit(400)),
      (snap) => {
        const items = snap.docs
          .map((d) =>
            mapFirestoreGeneralExpenseToModel(d.id, d.data() as Record<string, unknown>),
          )
          .sort((a, b) => b.date.localeCompare(a.date));
        callbacks.onGeneralExpenses(items);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, expensesPath),
    ),
    onSnapshot(
      query(collection(db, usersPath), ownerConstraint, limit(100)),
      (snap) => {
        const items = snap.docs
          .map((d) => mapFirestoreTeamUserToModel(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => {
            if (a.isPrimaryOwner && !b.isPrimaryOwner) return -1;
            if (!a.isPrimaryOwner && b.isPrimaryOwner) return 1;
            return a.name.localeCompare(b.name, 'es');
          });
        callbacks.onTeamUsers(items);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, usersPath),
    ),
    onSnapshot(
      query(collection(db, activitiesPath), ownerConstraint, limit(120)),
      (snap) => {
        const items = snap.docs
          .map((d) =>
            mapFirestoreUserActivityToModel(d.id, d.data() as Record<string, unknown>),
          )
          .sort((a, b) => b.timestampIso.localeCompare(a.timestampIso));
        callbacks.onUserActivities(items);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, activitiesPath),
    ),
  ];

  return () => {
    unsubs.forEach((u) => u());
  };
}

export async function saveGeneralExpenseDoc(
  userId: string,
  input: SaveGeneralExpenseInput,
  existing: GeneralExpenseRecord | null,
): Promise<{ id: string; duplicate: boolean }> {
  const rawKey = input.idempotencyKey || input.id || generateSafeId('gexp');
  const docId = existing?.id || (rawKey.startsWith('gexp_') ? rawKey : `gexp_${rawKey}`);
  const path = `users/${userId}/generalExpenses/${docId}`;
  const ref = doc(db, `users/${userId}/generalExpenses`, docId);
  const resolvedCardId =
    input.paymentMethod === 'Tarjeta de Crédito' && input.cardId ? input.cardId.trim() : '';

  try {
    if (existing) {
      const updatePayload: Record<string, unknown> = {
        date: input.date,
        billingPeriod: input.date.slice(0, 7),
        description: input.description.trim().slice(0, 160),
        merchant: input.merchant.trim().slice(0, 80),
        category: input.category,
        amount: Math.round(input.amountMinor),
        currency: input.currency,
        paymentMethod: input.paymentMethod,
        cardId: resolvedCardId,
        recurrence: input.recurrence,
        status: input.status,
        notes: input.notes.trim().slice(0, 400),
        attachmentName: (input.attachmentName || '').trim().slice(0, 160),
        updatedAt: serverTimestamp(),
      };
      await updateDoc(ref, updatePayload);
      return { id: docId, duplicate: false };
    }

    let duplicate = false;
    await runTransaction(db, async (trx) => {
      const snap = await trx.get(ref);
      if (snap.exists()) {
        duplicate = true;
        return;
      }
      const createPayload: Record<string, unknown> = {
        ownerId: userId,
        date: input.date,
        billingPeriod: input.date.slice(0, 7),
        description: input.description.trim().slice(0, 160),
        merchant: input.merchant.trim().slice(0, 80),
        category: input.category,
        amount: Math.round(input.amountMinor),
        amountUnit: 'minor',
        currency: input.currency,
        paymentMethod: input.paymentMethod,
        cardId: resolvedCardId,
        recurrence: input.recurrence,
        status: input.status,
        notes: input.notes.trim().slice(0, 400),
        attachmentName: (input.attachmentName || '').trim().slice(0, 160),
        idempotencyKey: docId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      trx.set(ref, createPayload);
    });
    return { id: docId, duplicate };
  } catch (err) {
    handleFirestoreError(
      err,
      existing ? OperationType.UPDATE : OperationType.CREATE,
      path,
    );
    throw err;
  }
}

export async function deleteGeneralExpenseDoc(
  userId: string,
  expenseId: string,
): Promise<void> {
  const path = `users/${userId}/generalExpenses/${expenseId}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/generalExpenses`, expenseId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
    throw err;
  }
}

export async function saveTeamUserDoc(
  userId: string,
  input: SaveTeamUserInput,
  existing: TeamUserRecord | null,
): Promise<string> {
  const docId = existing?.id || input.id || generateSafeId('usr');
  const path = `users/${userId}/teamUsers/${docId}`;
  const ref = doc(db, `users/${userId}/teamUsers`, docId);
  const safePhoto =
    input.photoUrl && /^https:\/\/.*/.test(input.photoUrl.trim())
      ? input.photoUrl.trim().slice(0, 1500)
      : '';
  const initials = buildUserInitials(input.name);
  const nowIso = new Date().toISOString();

  try {
    if (existing) {
      await updateDoc(ref, {
        name: input.name.trim().slice(0, 80),
        email: input.email.trim().toLowerCase().slice(0, 120),
        role: input.role,
        status: input.status,
        avatarColor: input.avatarColor,
        avatarInitials: initials,
        photoUrl: safePhoto,
        permissions: normalizePermissions(input.permissions, input.role),
        lastActiveAt: existing.lastActiveAt || nowIso,
        notes: input.notes.trim().slice(0, 240),
        isPrimaryOwner: Boolean(existing.isPrimaryOwner),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: userId,
        name: input.name.trim().slice(0, 80),
        email: input.email.trim().toLowerCase().slice(0, 120),
        role: input.role,
        status: input.status,
        avatarColor: input.avatarColor,
        avatarInitials: initials,
        photoUrl: safePhoto,
        permissions: normalizePermissions(input.permissions, input.role),
        lastActiveAt: nowIso,
        notes: input.notes.trim().slice(0, 240),
        isPrimaryOwner: Boolean(input.isPrimaryOwner),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    return docId;
  } catch (err) {
    handleFirestoreError(
      err,
      existing ? OperationType.UPDATE : OperationType.CREATE,
      path,
    );
    throw err;
  }
}

export async function deleteTeamUserDoc(
  userId: string,
  member: TeamUserRecord,
): Promise<void> {
  if (member.isPrimaryOwner) {
    throw new Error('No se puede eliminar al administrador principal de la cuenta.');
  }
  const path = `users/${userId}/teamUsers/${member.id}`;
  try {
    await deleteDoc(doc(db, `users/${userId}/teamUsers`, member.id));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
    throw err;
  }
}

export async function createUserActivityDoc(
  userId: string,
  input: CreateUserActivityInput,
): Promise<string> {
  const actId = generateSafeId('act');
  const path = `users/${userId}/userActivities/${actId}`;
  const ref = doc(db, `users/${userId}/userActivities`, actId);
  try {
    await setDoc(ref, {
      ownerId: userId,
      actorName: input.actorName.trim().slice(0, 80),
      actionLabel: input.actionLabel.trim().slice(0, 140),
      kind: input.kind,
      targetUserId: input.targetUserId ? input.targetUserId.slice(0, 128) : '',
      timestampIso: input.timestampIso || new Date().toISOString(),
      createdAt: serverTimestamp(),
    });
    return actId;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
    throw err;
  }
}
