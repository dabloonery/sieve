// Serves the made-up pages in store/demo/ by host name (make.sh maps the *.example hosts here), and stands in for
// Ollama at http://127.0.0.1:8080: it replays a real answer that qwen3:4b gave through Sieve's prompts on the same pages,
// recorded by sieve-eval (store/demo/replay.json), so the store run needs no model or GPU and never touches a
// real Ollama on this computer.
const demo = new URL("../demo/", import.meta.url).pathname;
const pages: { host: string }[] = JSON.parse(await Deno.readTextFile(`${demo}pages.json`));
const replay = JSON.parse(await Deno.readTextFile(`${demo}replay.json`));
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });

Deno.serve({ port: 8080, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
  const url = new URL(req.url);
  const host = url.hostname;
  if (Deno.env.get("SERVER_LOG")) console.log(req.method, req.url);
  if (host === "127.0.0.1") { // Sieve is set to Ollama at http://127.0.0.1:8080
    if (url.pathname === "/api/tags") return json({ models: [{ name: "qwen3:4b-instruct-2507", model: "qwen3:4b-instruct-2507", size: 2497293931 }] });
    const body = await req.json().catch(() => ({}));
    const user = String(body?.messages?.at(-1)?.content || "");
    const hits = replay.titles.map((t: string, i: number) => (user.includes(t) ? i : -1)).filter((i: number) => i >= 0);
    // The last pass carries every tab's note; a first-pass call carries one page.
    const content = hits.length > 1 ? replay.final : replay.notes[hits[0] ?? 0];
    return new Response(JSON.stringify({ message: { role: "assistant", content }, done: true }) + "\n", { headers: { "content-type": "application/x-ndjson" } });
  }
  if (!pages.some((p) => p.host === host)) return new Response("not found", { status: 404 });
  return new Response(await Deno.readTextFile(`${demo}${host.replaceAll(".", "_")}.html`), { headers: { "content-type": "text/html; charset=utf-8" } });
});
