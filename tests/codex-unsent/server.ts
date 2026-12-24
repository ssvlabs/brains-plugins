// A server that behaves like the real one for ingest_chat_turn. Shared by both Codex suites.
export type Turn = { account: string; session: string; role: string; content: string; id?: string; at: number };
export type SignIn = { account: string; since: number } | null;   // since: ms, like a real sign-in

export class Brains {
  stored: Turn[] = [];
  calls: { args: any; account: string; answered: string }[] = [];
  knowsIds = true;
  minAge = 1;   // 60 on the real server; the suites make the hook's own wait 1 second

  /** The text of the tool's answer, or an Error for a tool error. */
  call(signIn: { account: string; since: number }, args: any): string | Error {
    const answer = this.answer(signIn, args);
    this.calls.push({ args, account: signIn.account, answered: answer instanceof Error ? "error" : answer });
    return answer;
  }
  private answer({ account, since }: { account: string; since: number }, args: any): string | Error {
    if (!args.content) return "";
    const again = args.turn_id !== undefined;
    if (again && !this.knowsIds) return new Error("invalid arguments for ingest_chat_turn: unknown argument turn_id");
    if (again && !(Number.isInteger(args.age_seconds) && Number.isInteger(args.client_age_seconds))) return new Error("turn_id needs both ages");
    if (again && args.age_seconds < this.minAge) return new Error("sent again too early");
    const age = (Date.now() - since) / 1000;
    if (again && age < Math.max(args.age_seconds, args.client_age_seconds)) return '{"stored":false}';
    const at = Date.now() - (again ? args.age_seconds * 1000 : 0);
    const mine = this.stored.filter((t) => t.account === account && t.session === args.session_id);
    if (again) {
      if (mine.some((t) => t.id === args.turn_id)) return '{"stored":true}';
      const first = mine.find((t) => !t.id && t.role === args.role && t.content.trim() === args.content.trim() && t.at - at >= -5_000 && t.at - at <= 30_000);
      if (first) { first.id = args.turn_id; return '{"stored":true}'; }
    }
    this.stored.push({ account, session: args.session_id, role: args.role, content: args.content, id: args.turn_id, at });
    return again ? '{"stored":true}' : "";
  }
  of(account: string, session?: string) {
    return this.stored.filter((t) => t.account === account && (!session || t.session === session)).map((t) => t.content.trim());
  }
}
