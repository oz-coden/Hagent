// Single host, one writer. The host authenticates callers and selects the channel.
// Pass a dedicated sqlite(...).table("reminders") and an authorized Discord sender.
export function reminders(table, send) {
  return {
    schedule({ owner, channel, at, text }) {
      if (![owner, channel, text].every(v => typeof v === "string" && v.trim()) ||
          !Number.isSafeInteger(at) || at < 0) throw new TypeError("Invalid reminder");
      const id = crypto.randomUUID();
      table.set(id, { id, owner, channel, at, text, state: "pending" });
      return id;
    },
    cancel(id, owner) {
      const row = table.get(id);
      if (row?.state !== "pending" || row.owner !== owner) return false;
      table.set(id, { ...row, state: "cancelled" });
      return true;
    },
    async dispatch(now = Date.now()) {
      const due = [...table.values()].filter(r => r.state === "pending" && r.at <= now);
      for (const { id } of due.sort((a, b) => a.at - b.at)) {
        const row = table.get(id);
        if (row?.state !== "pending" || row.at > now) continue;
        // A crash anywhere after this write requires manual reconciliation.
        table.set(id, { ...row, state: "unknown" });
        await send(row.channel, { content: row.text, allowed_mentions: { parse: [] } });
        table.set(id, { ...row, state: "sent" });
      }
    },
  };
}
