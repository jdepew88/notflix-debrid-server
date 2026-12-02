import { connection } from "next/server";
import { passwordSignInEnabled } from "@/lib/auth";
import { serverConfig } from "@/lib/install/runtime";
import { authentikActive } from "@/lib/proxy-identity";
import LoginForm from "@/components/auth/LoginForm";
import { AuthentikSignIn } from "@/components/auth/AuthentikSignIn";

/**
 * Sign-in page. Decided on the server for every request, so where authentik is the only sign-in
 * (`accounts.passwordSignIn` off) the password form is never sent to the browser. A visitor with a
 * verified identity never gets here: src/proxy.ts sends them on to the profile picker.
 */
export default async function SignInPage() {
  await connection();
  if (passwordSignInEnabled()) return <LoginForm />;
  const cfg = serverConfig().authentik;
  return <AuthentikSignIn url={authentikActive() && cfg.publicUrl ? cfg.publicUrl : null} />;
}
