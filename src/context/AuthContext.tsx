import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  browserLocalPersistence,
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  reload,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import { toast } from 'sonner';
import { auth, googleProvider, testConnection } from '../lib/firebase';
import { mapFirebaseAuthError } from '../utils/authValidation';

export interface SignInOptions {
  rememberSession?: boolean;
}

export interface AuthContextValue {
  user: User | null;
  authReady: boolean;
  isDemoMode: false;
  signInWithGoogle: (options?: SignInOptions) => Promise<boolean>;
  signInWithEmail: (
    email: string,
    password: string,
    options?: SignInOptions,
  ) => Promise<{ ok: boolean; error?: string; code?: string }>;
  registerWithEmail: (
    displayName: string,
    email: string,
    password: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  resetPassword: (email: string) => Promise<{ ok: boolean; error?: string }>;
  resendVerificationEmail: () => Promise<void>;
  refreshUser: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function applySessionPersistence(rememberSession = true): Promise<void> {
  try {
    await setPersistence(
      auth,
      rememberSession ? browserLocalPersistence : browserSessionPersistence,
    );
  } catch {
    // Fallback to default Firebase persistence if storage is restricted
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  useEffect(() => {
    void testConnection();
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  const signInWithGoogle = useCallback(async (options?: SignInOptions) => {
    try {
      await applySessionPersistence(options?.rememberSession ?? true);
      await signInWithPopup(auth, googleProvider);
      toast.success('Sesión iniciada correctamente.');
      return true;
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      const msg = mapFirebaseAuthError(code);
      if (msg) toast.error(msg);
      return false;
    }
  }, []);

  const signInWithEmail = useCallback(
    async (email: string, password: string, options?: SignInOptions) => {
      try {
        await applySessionPersistence(options?.rememberSession ?? true);
        await signInWithEmailAndPassword(auth, email.trim(), password);
        toast.success('Sesión iniciada correctamente.');
        return { ok: true };
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        return { ok: false, error: mapFirebaseAuthError(code), code };
      }
    },
    [],
  );

  const registerWithEmail = useCallback(
    async (displayName: string, email: string, password: string) => {
      try {
        const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
        await updateProfile(cred.user, { displayName: displayName.trim() });
        try {
          await sendEmailVerification(cred.user);
        } catch (verifyErr) {
          console.warn('No se pudo enviar verificación automática:', verifyErr);
        }
        setUser(auth.currentUser);
        toast.success('Cuenta creada. Te enviamos un correo para verificar tu dirección.');
        return { ok: true };
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        return { ok: false, error: mapFirebaseAuthError(code) };
      }
    },
    [],
  );

  const resetPassword = useCallback(async (email: string) => {
    try {
      await sendPasswordResetEmail(auth, email.trim());
      return { ok: true };
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      return { ok: false, error: mapFirebaseAuthError(code) };
    }
  }, []);

  const resendVerificationEmail = useCallback(async () => {
    if (!auth.currentUser) return;
    try {
      await sendEmailVerification(auth.currentUser);
      toast.success('Correo de verificación reenviado.');
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      toast.error(mapFirebaseAuthError(code));
    }
  }, []);

  const refreshUser = useCallback(async () => {
    if (!auth.currentUser) return;
    try {
      await reload(auth.currentUser);
      setUser(auth.currentUser);
      if (auth.currentUser.emailVerified) {
        toast.success('Correo verificado. Ya puedes guardar tus datos en la nube.');
      } else {
        toast.info('Tu correo aún aparece sin verificar. Revisa tu bandeja o spam.');
      }
    } catch {
      toast.error('No se pudo actualizar el estado de tu cuenta.');
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await signOut(auth);
      toast.success('Sesión cerrada.');
    } catch {
      toast.error('No se pudo cerrar la sesión.');
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      authReady,
      isDemoMode: false,
      signInWithGoogle,
      signInWithEmail,
      registerWithEmail,
      resetPassword,
      resendVerificationEmail,
      refreshUser,
      logout,
    }),
    [
      user,
      authReady,
      signInWithGoogle,
      signInWithEmail,
      registerWithEmail,
      resetPassword,
      resendVerificationEmail,
      refreshUser,
      logout,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth debe utilizarse dentro de AuthProvider');
  return ctx;
}
