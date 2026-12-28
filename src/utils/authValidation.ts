export type AuthFieldErrors = Record<string, string>;

export const REMEMBERED_EMAIL_STORAGE_KEY = 'credicontrol_remembered_email_v1';
export const LOGIN_PREFERENCES_STORAGE_KEY = 'credicontrol_login_prefs_v1';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const BLOCKED_REDIRECT_PREFIXES = ['/login', '/registro', '/recuperar-contrasena'];

export function isValidEmail(email: string): boolean {
  return EMAIL_REGEX.test(email.trim());
}

export function validateLoginForm(email: string, password: string): AuthFieldErrors {
  const errors: AuthFieldErrors = {};
  if (!isValidEmail(email)) {
    errors.email = 'Ingresa un correo electrónico válido.';
  }
  if (!password || password.length < 6) {
    errors.password = 'La contraseña debe tener al menos 6 caracteres.';
  }
  return errors;
}

export function validateRegisterForm(
  displayName: string,
  email: string,
  password: string,
  confirmPassword: string,
): AuthFieldErrors {
  const errors: AuthFieldErrors = {};
  const name = displayName.trim();
  if (name.length < 2 || name.length > 80) {
    errors.displayName = 'Ingresa tu nombre completo (2 a 80 caracteres).';
  }
  if (!isValidEmail(email)) {
    errors.email = 'Ingresa un correo electrónico válido.';
  }
  if (password.length < 8) {
    errors.password = 'La contraseña debe tener al menos 8 caracteres.';
  } else if (!/[A-ZÁÉÍÓÚÑa-záéíóúñ]/.test(password) || !/[0-9]/.test(password)) {
    errors.password = 'Incluye al menos una letra y un número en tu contraseña.';
  }
  if (confirmPassword !== password) {
    errors.confirmPassword = 'Las contraseñas no coinciden.';
  }
  return errors;
}

export function validateResetEmailForm(email: string): AuthFieldErrors {
  const errors: AuthFieldErrors = {};
  if (!isValidEmail(email)) {
    errors.email = 'Ingresa un correo electrónico válido para enviarte el enlace.';
  }
  return errors;
}

export interface PasswordStrengthResult {
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  checks: {
    minLength: boolean;
    hasLetter: boolean;
    hasNumber: boolean;
    hasUpperOrSymbol: boolean;
  };
}

export function evaluatePasswordStrength(password: string): PasswordStrengthResult {
  const value = password || '';
  const checks = {
    minLength: value.length >= 8,
    hasLetter: /[A-ZÁÉÍÓÚÑa-záéíóúñ]/.test(value),
    hasNumber: /[0-9]/.test(value),
    hasUpperOrSymbol: /[A-ZÁÉÍÓÚÑ]/.test(value) || /[^A-Za-z0-9\s]/.test(value),
  };

  if (!value) {
    return { score: 0, label: 'Sin definir', checks };
  }

  let points = 0;
  if (checks.minLength) points += 1;
  if (checks.hasLetter) points += 1;
  if (checks.hasNumber) points += 1;
  if (checks.hasUpperOrSymbol && value.length >= 10) points += 1;

  const score = Math.min(4, Math.max(1, points)) as 1 | 2 | 3 | 4;
  const label =
    score === 1
      ? 'Débil'
      : score === 2
        ? 'Mejorable'
        : score === 3
          ? 'Buena'
          : 'Muy segura';

  return { score, label, checks };
}

export function sanitizePostLoginRedirect(rawPath: unknown): string {
  if (typeof rawPath !== 'string') return '/';
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  if (BLOCKED_REDIRECT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    return '/';
  }
  return trimmed;
}

export function readRememberedEmail(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(REMEMBERED_EMAIL_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function writeRememberedEmail(email: string, remember: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = email.trim();
    if (remember && clean) {
      window.localStorage.setItem(REMEMBERED_EMAIL_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(REMEMBERED_EMAIL_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors gracefully
  }
}

export function mapFirebaseAuthError(code: string): string {
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Correo electrónico o contraseña incorrectos.';
    case 'auth/email-already-in-use':
      return 'Ya existe una cuenta registrada con este correo electrónico.';
    case 'auth/account-exists-with-different-credential':
      return 'Este correo ya está vinculado a otro método de acceso. Intenta ingresar con Google.';
    case 'auth/weak-password':
      return 'La contraseña es demasiado débil. Usa al menos 8 caracteres con letras y números.';
    case 'auth/invalid-email':
      return 'El formato del correo electrónico no es válido.';
    case 'auth/too-many-requests':
      return 'Demasiados intentos fallidos. Espera unos minutos e intenta nuevamente.';
    case 'auth/operation-not-allowed':
      return 'El acceso con correo y contraseña aún no está habilitado en Firebase Authentication. Actívalo en la consola de Firebase o ingresa con Google.';
    case 'auth/popup-blocked':
      return 'El navegador bloqueó la ventana de Google. Permite las ventanas emergentes e intenta de nuevo.';
    case 'auth/network-request-failed':
      return 'Error de red. Verifica tu conexión a internet.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return '';
    default:
      return 'No se pudo completar la operación de autenticación. Intenta nuevamente.';
  }
}
