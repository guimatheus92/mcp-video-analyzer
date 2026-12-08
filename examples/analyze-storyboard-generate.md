# Analyze a reference video, then storyboard and generate separately

This optional, client-side recipe combines video analysis with a separate video
generation service. **mcp-video-analyzer remains analysis-only:** it reads
existing videos and does not create videos or call a generation provider.
Generation is not required to use any of its tools.

## Who does what?

| Component | Responsibility |
|-----------|----------------|
| mcp-video-analyzer | Return transcripts, timestamped frames, OCR text, metadata, and an annotated timeline from an existing video |
| The user's AI client/agent | Inspect that evidence, interpret the video's structure, draft an original storyboard, and coordinate separately authorized tool calls |
| A separate generation MCP and its provider | Generate new clips on the provider's infrastructure, using the user's own account and credits |

```text
User's AI client/agent
  |-- mcp-video-analyzer: read an existing video
  |-- agent: interpret evidence and propose a storyboard
  `-- separate generation MCP: submit approved inputs to its provider
```

The two MCP servers do not call each other. The client coordinates the workflow;
there is no generation adapter, automatic handoff, or bundled connector here.

## Before starting

- Use an AI client that supports multiple MCP servers and image inspection.
  Configure mcp-video-analyzer using the [project setup instructions](../README.md).
- Configure a generation provider separately, only if you want to generate clips.
  Verify its publisher, endpoint, permissions, data handling, and pricing using
  its current official documentation before connecting or authorizing it.
- Use reference videos and assets you own or have permission to use. Do not send
  confidential footage, personal information, or other people's likenesses to a
  generation provider without the appropriate permission.
- Review the AI client's and any configured transcription backend's data handling
  too. Analyzing a local file does not make the entire workflow offline.

**Optional provider example:** Kling AI publishes an
[MCP setup and usage guide](https://kling.ai/app/mcp/guide). Users choosing Kling
configure it in their own client and authorize their own account; this repository
does not install its plugins, supply credentials, or pay for generation. Kling is
an example, not a dependency or an endorsement. Other generation providers can
fill the same role.

## 1. Read the reference video

Ask the agent to call `analyze_video` with these arguments, replacing the source
placeholder with a supported URL or an absolute local file path:

```json
{
  "url": "<reference-video-url-or-absolute-local-path>",
  "options": {
    "detail": "standard"
  }
}
```

Have the agent inspect the returned images as well as the transcript and OCR.
Ask it to cite timestamps for observations about the opening hook, framing,
on-screen text, and visible transitions. These creative interpretations come
from the agent, not from a dedicated pacing or storyboard tool in this server.

Sampled, deduplicated frames are not a frame-accurate edit list. For a transition
that needs closer inspection, request `analyze_moment` or `get_frame_burst` over
that short range. Preserve returned fractional times and distinguish measured
source-frame times from browser seek targets when available. Relay relevant
`warnings`; missing transcript or frames must not become invented observations.

An example instruction to the agent:

> Analyze this reference video using mcp-video-analyzer. Inspect the images and
> cite timestamps. Separate observed facts from your interpretation of its
> structure and pacing. Do not call a generation provider or upload reference
> assets.

## 2. Draft an original storyboard

Give the agent your own brief: subject, audience, intended length, aspect ratio,
message, and permitted assets. Ask for a storyboard containing each proposed
shot's duration, composition, on-screen text, generation prompt, and required
assets.

Use the reference to discuss general structure, not to copy its footage, script,
music, branding, or a person's likeness. Review and edit the storyboard before
moving on. You can stop here and use the analysis or storyboard without
connecting any generation service.

## 3. Approve data sharing and spending

Before any asset upload or generation call, require the agent to present:

- The selected provider, destination, and account to be used.
- The exact prompts and assets it proposes to send.
- The number, duration, and format of clips requested.
- The provider's quoted cost, or an explicit statement that the cost is unknown.

Give explicit approval for both the data transfer and the generation cost or
budget. If cost cannot be established, pause for a user decision rather than
assuming generation is free. Do not reuse the analyzer's download cookies or
other credentials for the generation provider.

A local path supplied to mcp-video-analyzer is not automatically an uploaded
asset or a URL the generation service can access.

## 4. Generate through the separate provider

Only after approval, the agent calls the separately configured generation MCP.
Use that server's current tool schemas and official instructions for submitting
jobs, checking status, and retrieving results; tool names and supported features
are provider-specific.

Report failures and stay within the approved budget. Do not silently retry paid
jobs or send additional assets outside that approval. Ask where to save results
before downloading them, and report a local file only after the download
succeeds. Result URLs, retention periods, and expiration rules depend on the
provider.

This step runs through the generation provider, not mcp-video-analyzer. This
guide does not configure or validate a particular third-party connector.

## 5. Optionally read the result

Once the user has downloaded a generated clip, the agent can pass its absolute
local path to `analyze_video` and compare the returned evidence against the
approved storyboard. Keep the reference video's observations, proposed shots,
and observations of the generated clip clearly separated.

That final step is still video reading. No generation tools, runtime
dependencies, default MCP configuration, or application code need to change in
this repository.
