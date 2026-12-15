// Enrolment (T-1491, REQ-AUTH-009): a new staff member enters the invite code an admin gave them, then creates a passkey on this device.
import { Enrol } from './Enrol.tsx';

export default function EnrolPage() {
  return (
    <main style={{ maxWidth: 480, margin: '10vh auto', padding: 24 }}>
      <h1>Zuz admin</h1>
      <p>Enter your invite code, then create a passkey on this device or a security key.</p>
      <Enrol />
      <p className="muted">
        Already enrolled? <a href="/auth/sign-in">Sign in</a>
      </p>
    </main>
  );
}
