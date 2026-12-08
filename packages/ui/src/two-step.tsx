import { useState } from 'react';
import { api, RequestError } from './api.ts';
import { Field, Form } from './index.tsx';

/** Connects an authenticator app. Used by restaurant owners and by Super Admin. */
export function TwoStepSetup({
  email,
  password,
  onDone,
  onAlreadyOn,
}: {
  email: string;
  password?: string;
  onDone: () => void;
  onAlreadyOn?: () => void;
}) {
  const [setup, setSetup] = useState<{ factor_id: string; qr_code: string; secret: string; password: string } | null>(
    null,
  );

  if (!setup) {
    return (
      <Form
        submit="Continue"
        onSubmit={async (values) => {
          const known = password ?? values.password ?? '';
          try {
            const answer = await api.post<{ factor_id: string; qr_code: string; secret: string }>('/auth/mfa/enrol', {
              email,
              password: known,
            });
            setSetup({ ...answer, password: known });
          } catch (error) {
            if (onAlreadyOn && error instanceof RequestError && error.code === 'TOTP_ALREADY_ON') return onAlreadyOn();
            throw error;
          }
        }}
      >
        {!password && <Field label="Your password" name="password" type="password" autoComplete="current-password" />}
      </Form>
    );
  }
  return (
    <div className="grid gap-4">
      <p>Scan this with an authenticator app such as Google Authenticator. Then enter the 6 digits it shows.</p>
      <img
        src={setup.qr_code}
        alt="QR code for your authenticator app"
        className="size-48 border border-line bg-white p-2"
      />
      <p className="text-sm text-quiet">
        Cannot scan? Type this key into the app: <code className="break-all">{setup.secret}</code>
      </p>
      <Form
        submit="Turn on two-step login"
        onSubmit={async ({ totp }) => {
          await api.post('/auth/mfa/confirm', { email, password: setup.password, factor_id: setup.factor_id, totp });
          onDone();
        }}
      >
        <Field label="6 digits" name="totp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
      </Form>
    </div>
  );
}
