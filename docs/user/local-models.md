# Local models

Alstead Workshop can run your agents on models served from a computer you control, such as Ollama,
LM Studio, llama.cpp's `llama-server` or vLLM. Workshop does not run models itself: a provider
such as Pi or OpenCode talks to your model server, and Workshop drives that provider. Link the
provider to a registered server as below, or configure the endpoint in the provider yourself, for example Pi's
`~/.pi/agent/models.json` or OpenCode's `opencode.json`. `localhost` means the computer running
the Workshop server, even when you are connected from a phone or another computer.

## Pick and install a model

Settings → Local models checks what this computer can run and recommends an open model that runs fully offline through [Ollama](https://ollama.com).

### Get started

1. Install Ollama and open it.
2. Open Settings → Local models. Workshop reads the computer's memory, GPU and free disk space.
3. The **Best pick for this computer** is the strongest model that fits in GPU memory (or unified memory on Apple Silicon), can call tools, and has room on disk. Select **Install** to download it.
4. When it's installed, select **Check**. Workshop asks the model to call a tool and use the answer, and reports its speed in tokens per second.
5. Select **Use in a chat**. It opens **Use a local model** (further down the same page), which links an agent to the model so you can pick it in a thread.

### How the ratings work

- **Runs well**: fits fully in GPU or unified memory.
- **Runs slowly**: spills into system memory. It works, but answers are slow.
- **Too big**: needs more memory than this computer has. Install is turned off.

On Apple Silicon, macOS keeps part of unified memory for itself, so Workshop budgets about two-thirds of it (three-quarters on machines with more than 36 GB).

The scan runs on the computer Workshop's server runs on. When you control a remote computer from your phone or another browser, the ratings are for that remote computer.

### `$0` Local Model Benchmark & JEV Lane Auto-Tuner

Click **Run `$0` Local Benchmark** on **Settings → Local models** to sequentially benchmark each ready loopback model (`127.0.0.1` / `localhost` / `[::1]` only, zero cloud traffic, automatic `keep_alive: 0` unload after every model) for real streaming TTFT and decode speed (`tok/s`), then click **Apply Optimal JEV Lanes** to assign **Quick**, **Code**, **Deep**, and **Vision** lanes in `task-routing-policy.json`. Linked local instances fail closed when an offline/dead local server is unreachable (never falling back silently to a cloud API) and compact prompts to stay within 32K local model context windows.

## Use a local model

**Use a local model**, under the model servers in **Settings → Local models**, sets everything up in one step. The command
palette offers it for each computer where you may manage providers, and the model picker offers it
until that computer has a model server. It looks for model servers running on the computer chosen in the settings scope
selector: Ollama, LM Studio, llama.cpp, vLLM and SGLang at their usual ports, plus any other port a
program on that computer listens on. It only looks at that computer itself and sends no keys. Pick
a server and a model, and it registers the server, links Pi, OpenCode or Codex to it (whichever are
installed and turned on there; Codex is experimental), and, if you tick the box, makes the model the
default for new threads on that computer. The box starts unticked when another model is already the
default, and once saved you can put that one back. Running it again for a server that is already set up
reuses the same entries. A server that lists its models only with an API key is offered through
**Add server**, so you can enter the key.

When no model server there serves a model yet, the dialog lists models that fit that computer, best
fit first, with each one's download size and the memory it needs at 32K context. Without Ollama it
offers **Install Ollama**, which opens Ollama's download page in your browser. With Ollama running,
**Get** downloads the model through it and shows the progress; **Cancel**, or closing the dialog,
stops the download, and Ollama keeps what it already has for next time. Once the model is there,
choose the agent and finish as above. Nothing is downloaded until you press **Get**.

### Which models fit

Next to each model, the model servers in **Settings → Local models** and **Use a local model** say whether it **Fits**, is
**Tight** or is **Too big for this computer**. Workshop compares the model's size, plus the memory
its context window takes, with what the computer running the Workshop server can give it: on a Mac,
the share of memory its GPU may use; with an NVIDIA graphics card, the card's own memory, where
**Tight** also means part of the model would run from system memory, more slowly. A label shows only
for a model server on that same computer, and only when the server reports the model's size, as
Ollama does. Hover a label for the figures behind it; they are estimates, for Ollama's default
context and cache settings. If you set `OLLAMA_CONTEXT_LENGTH` or a quantized KV cache on Ollama, a
model needs a different amount.

When a server on that computer stops answering, for example because it restarted on another port,
**Find server** looks for it again there and moves its address to the one you pick. It is on the
server's row, and on the notice the message box shows while the chosen model's server is down and
no fallback serves the model. A
saved key belongs to the server's host and port, so moving it deletes the key: **Find server** then
opens the server's settings with the new address filled in, for you to type the key again.

## Register model servers

Below the models, **Settings → Local models** keeps a list of the OpenAI-compatible model servers a computer can reach,
and checks each one so you can see whether it is up, which engine it runs, the models it serves
with their context windows, and its current load. Choose the computer in the settings scope
selector, then use **Add server** with the server's address, such as `http://localhost:11434/v1`.
The list belongs to that computer, and `localhost` means that computer. Servers are checked as often
as the **Health check interval** in **Settings → Providers**. The page updates as soon as a check
finds something new, such as a server going down or serving other models, so it shows when
something last changed, as `No change since 2:14 PM`, with the load from that check. **Check
again** checks every server now and shows the result, with how long ago it checked.

An API key, if the server needs one, is kept with that computer's secrets and is never shown
again; leave the field empty to keep it, or remove it while editing. Changing the address to
another host or port deletes the saved key, so enter the key again if the new address needs one. Turning a server off stops
the checks without forgetting it. Registering a server changes nothing by itself: a Pi, OpenCode or
Codex instance you [link to it](#link-a-provider-to-a-model-server) sends its requests there through
Workshop, and other providers keep the endpoint configured in the provider itself.

Each computer keeps its own list, because `localhost` means a different computer on each. Servers
registered on your other connected computers are listed with **Add here**, with `localhost` already
replaced by the name or network address of the computer that runs them. A key is never copied
between computers, so enter it again if the server uses one.

The server an instance is linked to under **Model server** on the provider's card in **Settings →
Providers** also decides whether it counts as local. While that server is on and its address is on your own network
(`localhost`, a private or Tailscale address, a `.local` name or a `.ts.net` tailnet name), the
instance counts as local and **Runs local models** shows as on; turn it off if that server passes
requests on to a cloud model. A server at any other address may be a cloud gateway, so linking it
does not make the instance local: turn on **Runs local models** yourself if every model it serves
runs on a computer you control. If the server is turned off or removed, the card shows a warning and
the instance goes back to its own **Runs local models** setting.

The model button in the message box names the computer a local instance's linked server runs on,
and the instance's tooltip in the model picker adds the server and whether it is ready. If that
server is up but no longer lists the chosen model, for example after it swapped models, the message
box says so with what it serves instead, and the default **Model** in settings shows the same
warning.

## Mark an instance as local

Turn on **Runs local models** on the provider's card in **Settings → Providers** when every model
that instance can select runs on a computer you control. Workshop takes your word for it; if the
instance can also reach a cloud model, give the local models their own instance instead.

Local instances come first in the model picker, where their tooltip reads `Name · Local`, and new
threads start on a ready local instance unless you chose a default model.

## Link a provider to a model server

<!-- Setting names match the Settings → Local models page and the provider card's Model server
setting; keep them in step with that UI. -->

Register your model server by its address in **Settings → Local models**, then choose it as the
**Model server** on a Pi, OpenCode or Codex instance's card in **Settings → Providers**. The link
makes the instance count as local only when the server's address is on a private network and you
haven't marked the instance as cloud; a server on a public host is still reached through the
gateway, but background writing treats it as cloud.

- **Pi** needs no `models.json` entry: while the server is on and ready, Workshop adds it to Pi as
  `t3-<server>` with every model the server reports, sized to the context window it serves, so you
  pick a model such as `t3-rtx/your-model-id` in the model picker. If the server is off or not
  ready, Pi runs exactly as it would unlinked.
- **OpenCode** gets the same `t3-<server>` provider next to the ones in your own OpenCode config,
  which stays as it is. This works for OpenCode servers Workshop starts; an instance with a
  **Server URL** keeps using that server's own configuration. If the model server is off or not
  ready, OpenCode runs on its own configuration.
- **Codex** is experimental here and needs a server that serves the OpenAI Responses API, such as
  vLLM. Its model picker then lists only the server's models. While the instance counts as local
  and the server is not ready, has been removed, or does not serve that API, Codex lists no models
  and waits, instead of running on your OpenAI sign-in. Turning the server off makes an instance you
  haven't marked local use your sign-in again. The provider card says which applies. A linked
  Codex gets 33 of Workshop's tools instead of 83, so requests are smaller and replies come faster,
  but it can't use the browser preview or devices. Turn off **Lean tools for Codex** in
  **Settings → Local models** to give it every tool; a thread picks up the change the next time it starts Codex.

The provider's requests then go through Workshop's gateway on this computer, which:

- sends at most the server's **Max concurrent requests** at once (when that is empty, what the
  server reports, or one) and queues the rest. Chat goes ahead of scheduled tasks, which go ahead of background writing, and
  anything waiting 30 seconds is treated as chat so nothing waits forever. A request still queued
  after 10 minutes, or arriving when 64 are already queued, fails.
- records each request's tokens, cached tokens, queue wait, time to first token and decode speed
  for 30 days. It never records the prompt or the reply.
- stops a streaming reply that has run away, so it no longer holds the model server: one that keeps
  repeating the same text, one that reasons for about 128 KB without answering or calling a tool,
  and one that sends nothing for 5 minutes, before its first token or after. The
  thread then says why, with **Continue** and **Choose model**. To let one server's replies run on,
  edit it in **Settings → Local models** and turn off **Stop runaway replies**.
- stops a request on the server as soon as its thread stops or Workshop shuts down.

A server can name a **Fallback server** for when it is down: its last check did not find it
ready, or connecting to it failed. Only then does a request go to the fallback, and only if the
fallback serves the same model. While the first server is up, requests wait in its queue even
when the fallback is idle, and a request never moves to a cloud model. A session that starts
while the first server is down uses the fallback from the start, if the fallback is ready;
otherwise it runs as described above for its provider.

Changing the link, or a server's address, key, on switch or **Stop runaway replies**, applies to
sessions that start afterwards; a running session keeps the server and settings it started with.

When a linked Pi compacts a long thread, it writes the summary as one more message on the
conversation it already sent, so the server answers from its prompt cache instead of reading the
whole thread again. The last two turns stay word for word. When that would not fit, or Pi
restarted since its last request, Pi compacts the usual way.

## Images

A linked Pi gets your image attachments unless its model is known to read text only. Workshop
learns that from the model server when it says so (Ollama, LM Studio and llama.cpp do), or from a
check. In **Settings → Local models**, press **Check images** next to a model: Workshop asks it to
name the colour of four test images, through the same queue as your threads, and marks it **Reads
images** or **Text only**. A model nobody has checked still gets the image, and a server that can't
read it says so in the thread. Attaching an image while a text-only model is chosen shows a notice
in the composer with **Choose model**. A running Pi keeps the model list it started with, so a new
mark applies to sessions that start afterwards. A model a check marked **Text only** can be checked
again at any time, in case it misread one image; one marked **Reads images** can be checked again a
day later, in case the server now runs different weights under the same name.

## Background writing

Thread titles, branch names, commit messages, pull request text, review guides and voice transcript
cleanup go to a ready local instance, using a model it serves, until you pick a **Text generation
model** in **Settings → General**. While that setting is automatic it reads `Automatic:` followed by
the local model in use. Resetting the setting makes it automatic again. A model you pick yourself,
including a cloud model, is used whenever it can run, whatever the fallback below says. That
includes a **Cleanup model** picked in **Settings → Voice**.

**Text generation fallback** in the same section decides where this work goes when its model can't
run, for example because its provider is turned off, on this computer or for the project, or is
signed out:

- **Local models only** (the default): a ready local instance takes over. Once any instance
  counts as local, background writing never moves to a cloud model; when no local instance is ready
  it fails with an error asking you to start your local provider. While no instance counts as local,
  nothing changes from before.
- **Any provider**: a ready local instance takes over. If none is ready and your provider is turned
  off, another enabled provider does.
- **Don't fall back**: background writing stays on the model you picked.

## Usage

On **Usage**, models offered by a local instance show **Local** instead of a price and stay
out of the cost total and cost charts, even when a cloud API sells a model with the same name. Set
a price for one in **Model prices** to see an estimated equivalent API spend on its row. A model counts as
local only for the provider that offers it and under the exact name that provider records, so the
same model run through a cloud provider keeps its price.

Runs a linked Pi or OpenCode sent to a registered model server, recorded as `t3-<server>/<model>`,
are never priced as cloud spend. They show **Local** while that server is registered and counts as
local, even when it is down or nothing links to it any more. After you remove the server they show
**Unpriced**, or the estimate from a price you set.

**Local compute**, below the breakdown, lists what the gateway sent to each model server and model
over the last 24 hours or 7 days: requests and failures, prompt and output tokens, the cached share
of prompts (counted only over requests whose server reports cache use), time to first token and
queue wait as median and 95th percentile, and decode speed. Tools that call your model server
directly are not counted.

While the gateway holds a thread's request because its server is busy, the thread's working line
reads `Waiting for rtx · 2 ahead` and its row in the sidebar reads `Queued · 2 ahead`. In the
thread's details, **Last request** shows the latest request's prompt size, cached share, timings
and which server answered, including when a fallback did. It also notes when the instructions or tools changed, or a different server answered, since
the previous request; either one usually explains a low cached share.
