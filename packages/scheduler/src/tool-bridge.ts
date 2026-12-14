import { z } from "zod";
import type { Ticket } from "./engine";
import type { TaskSecurity } from "./security";
/** A supervisor binds identity once. Extension output cannot replace the ticket, grant or subject. */
export class ExtensionToolBridge {
  constructor(
    private security: TaskSecurity,
    private session: string,
    private ticket: Ticket,
    private grant: string,
    private subject: string,
  ) {}
  verifyCode(hash: string) {
    return this.security.verifyCode(
      this.session,
      this.ticket,
      this.grant,
      this.subject,
      hash,
    );
  }
  async request(raw: unknown) {
    let id: string | number | null = null;
    try {
      const v = z
        .object({
          jsonrpc: z.literal("2.0"),
          id: z.union([z.string().max(80), z.number().int()]),
          method: z.literal("tools/call"),
          params: z
            .object({ name: z.string().max(80), arguments: z.unknown() })
            .strict(),
        })
        .strict()
        .parse(raw);
      id = v.id;
      const result = await this.security.invoke(
        this.session,
        this.ticket,
        this.grant,
        this.subject,
        v.params.name,
        v.params.arguments,
      );
      return { jsonrpc: "2.0", id, result };
    } catch (e) {
      if (id === null)
        try {
          await this.security.invoke(
            this.session,
            this.ticket,
            this.grant,
            this.subject,
            "invalid.protocol",
            {},
          );
        } catch {}
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32003,
          message:
            e instanceof Error && /^[A-Z_]{1,80}$/.test(e.message)
              ? e.message
              : "TOOL_REQUEST_REJECTED",
        },
      };
    }
  }
}
