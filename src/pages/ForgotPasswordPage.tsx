import React, { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AlertCircle, ArrowLeft, CheckCircle2, Loader2, Mail } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { readRememberedEmail, validateResetEmailForm } from '../utils/authValidation';
import { AuthShell } from '../components/AuthShell';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';

export function ForgotPasswordPage() {
  const { resetPassword } = useAuth();
  const location = useLocation();
  const routeState = (location.state as { email?: string; from?: string } | null) || null;
  const [email, setEmail] = useState(routeState?.email || readRememberedEmail() || '');
  const [emailError, setEmailError] = useState('');
  const [formError, setFormError] = useState('');
  const [sent, setSent] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    const errs = validateResetEmailForm(email);
    setEmailError(errs.email || '');
    if (errs.email) return;

    setSubmitting(true);
    try {
      const res = await resetPassword(email);
      if (res.ok) {
        setSent(true);
      } else if (res.error) {
        setFormError(res.error);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      title="Recuperar contraseña"
      subtitle="Te enviaremos un enlace seguro para restablecer el acceso a tu cuenta."
      activeMode="reset"
    >
      {sent ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-100">
            <div className="flex items-center gap-2 font-semibold">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>Correo enviado</span>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-emerald-800 dark:text-emerald-200">
              Si existe una cuenta asociada a <strong>{email.trim()}</strong>, recibirás
              instrucciones para restablecer tu contraseña. Revisa también tu carpeta de correo no
              deseado.
            </p>
          </div>
          <Button
            asChild
            variant="primary"
            size="lg"
            className="h-11 w-full bg-gradient-to-r from-[#1D63ED] to-[#2563EB] font-semibold text-white"
          >
            <Link to="/login" state={{ from: routeState?.from }}>
              Volver a iniciar sesión
            </Link>
          </Button>
          <button
            type="button"
            onClick={() => setSent(false)}
            className="w-full text-center text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer"
          >
            Intentar con otro correo
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
          {formError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <span>{formError}</span>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="reset-email" className="text-slate-700 dark:text-slate-200">
              Correo electrónico registrado
            </Label>
            <div className="relative">
              <Mail
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400"
              />
              <Input
                id="reset-email"
                type="email"
                autoComplete="email"
                placeholder="nombre@correo.com"
                disabled={submitting}
                aria-invalid={Boolean(emailError)}
                className="h-11 pl-9.5 dark:border-slate-700 dark:bg-slate-900/70 dark:text-white dark:placeholder:text-slate-500"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (emailError) setEmailError('');
                }}
              />
            </div>
            {emailError && (
              <p className="text-xs font-medium text-rose-600 dark:text-rose-400">{emailError}</p>
            )}
          </div>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={submitting}
            className="h-11 w-full bg-gradient-to-r from-[#1D63ED] to-[#2563EB] font-semibold text-white hover:from-[#1A56D4] hover:to-[#1D4ED8]"
          >
            {submitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Enviando enlace...</span>
              </>
            ) : (
              'Enviar enlace de recuperación'
            )}
          </Button>

          <div className="pt-2 text-center">
            <Link
              to="/login"
              state={{ from: routeState?.from }}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#1D63ED] hover:underline dark:text-sky-400"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Volver a iniciar sesión</span>
            </Link>
          </div>
        </form>
      )}
    </AuthShell>
  );
}
