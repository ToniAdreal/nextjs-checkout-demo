"use client";

import { useState } from "react";

export default function AuthForm({ mode }: { mode: "login" | "register" }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const res = await fetch(`/api/auth/${mode}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    if (res.ok) {
      window.location.href = "/";
      return;
    }
    const data = await res.json().catch(() => null);
    setError(data?.error ?? `Request failed (${res.status})`);
  }

  return (
    <main>
      <h1>{mode === "login" ? "Log in" : "Register"}</h1>
      <form onSubmit={submit}>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        <button type="submit">{mode === "login" ? "Log in" : "Create account"}</button>
        {error ? <p role="alert">{error}</p> : null}
      </form>
      <p>
        {mode === "login" ? (
          <>
            No account yet? <a href="/register">Register</a>
          </>
        ) : (
          <>
            Already registered? <a href="/login">Log in</a>
          </>
        )}
      </p>
    </main>
  );
}
