<script lang="ts">
  import { parseMarkdown, type InlineToken } from "../lib/markdown";

  interface Props {
    content: string;
    compact?: boolean;
  }

  let { content, compact = false }: Props = $props();

  const blocks = $derived(parseMarkdown(content));
</script>

{#snippet renderInline(tokens: InlineToken[])}
  {#each tokens as token, idx (idx)}
    {#if token.type === "code"}
      <code class="md-inline-code">{token.text}</code>
    {:else if token.type === "strong"}
      <strong>{token.text}</strong>
    {:else if token.type === "em"}
      <em>{token.text}</em>
    {:else if token.type === "link"}
      <a href={token.href} target="_blank" rel="noopener noreferrer">
        {token.label}
      </a>
    {:else}
      {token.text}
    {/if}
  {/each}
{/snippet}

<div class={["safe-md", compact && "compact"]}>
  {#each blocks as block, bIdx (bIdx)}
    {#if block.type === "heading"}
      {#if block.level === 1}
        <h1 class="md-h1">{@render renderInline(block.tokens)}</h1>
      {:else if block.level === 2}
        <h2 class="md-h2">{@render renderInline(block.tokens)}</h2>
      {:else if block.level === 3}
        <h3 class="md-h3">{@render renderInline(block.tokens)}</h3>
      {:else}
        <h4 class="md-h4">{@render renderInline(block.tokens)}</h4>
      {/if}
    {:else if block.type === "code"}
      <div class="md-code-wrap">
        {#if block.lang}
          <div class="md-code-lang mono">{block.lang}</div>
        {/if}
        <pre class="md-pre"><code class="mono">{block.content}</code></pre>
      </div>
    {:else if block.type === "list"}
      {#if block.ordered}
        <ol class="md-list">
          {#each block.items as item, iIdx (iIdx)}
            <li>{@render renderInline(item)}</li>
          {/each}
        </ol>
      {:else}
        <ul class="md-list">
          {#each block.items as item, iIdx (iIdx)}
            <li>{@render renderInline(item)}</li>
          {/each}
        </ul>
      {/if}
    {:else if block.type === "blockquote"}
      <blockquote class="md-quote">
        {#each block.lines as line, lIdx (lIdx)}
          <p>{@render renderInline(line)}</p>
        {/each}
      </blockquote>
    {:else if block.type === "hr"}
      <hr class="md-hr" />
    {:else}
      <p class="md-p">{@render renderInline(block.tokens)}</p>
    {/if}
  {/each}
</div>

<style>
  .safe-md {
    display: flex;
    flex-direction: column;
    gap: 10px;
    font-size: 0.91rem;
    line-height: 1.65;
    word-break: break-word;
  }

  .safe-md.compact {
    gap: 7px;
    font-size: 0.87rem;
    line-height: 1.55;
  }

  .md-h1,
  .md-h2,
  .md-h3,
  .md-h4 {
    margin: 4px 0 0;
    line-height: 1.3;
    letter-spacing: -0.01em;
  }

  .md-h1 {
    font-size: 1.25rem;
    border-bottom: 1px solid var(--border);
    padding-bottom: 4px;
  }

  .md-h2 {
    font-size: 1.1rem;
  }

  .md-h3 {
    font-size: 0.98rem;
  }

  .md-h4 {
    font-size: 0.9rem;
    color: var(--text-muted);
  }

  .md-p {
    margin: 0;
    white-space: pre-wrap;
  }

  .md-list {
    margin: 0;
    padding-left: 20px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .md-inline-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.84em;
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--bg-subtle);
    border: 1px solid var(--border);
  }

  .md-code-wrap {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-input);
    overflow: hidden;
  }

  .md-code-lang {
    font-size: 0.72rem;
    color: var(--text-muted);
    padding: 4px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-subtle);
  }

  .md-pre {
    margin: 0;
    padding: 10px 12px;
    overflow-x: auto;
    font-size: 0.82rem;
    line-height: 1.5;
  }

  .md-quote {
    margin: 0;
    padding: 6px 12px;
    border-left: 3px solid var(--accent);
    background: var(--bg-subtle);
    border-radius: 0 6px 6px 0;
    color: var(--text-muted);
  }

  .md-quote p {
    margin: 0;
  }

  .md-hr {
    border: 0;
    border-top: 1px solid var(--border);
    margin: 4px 0;
  }
</style>
