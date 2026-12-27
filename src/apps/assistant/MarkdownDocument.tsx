import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema, type Options } from 'rehype-sanitize';
import { Markdown, type RehypePlugins } from '@/shared/assistant/Markdown';

/**
 * What a document's HTML may be: the library's schema, which follows
 * GitHub's (no scripts, frames, forms, styles, classes or handlers), less
 * `<source>`, so a `<picture>` is its plain `<img>`, which the Markdown view
 * loads its own way, and with links to files on this computer kept, as they
 * are in Markdown's own syntax.
 */
const SCHEMA: Options = {
  ...defaultSchema,
  tagNames: defaultSchema.tagNames?.filter((name) => name !== 'source'),
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), 'file'],
    src: [...(defaultSchema.protocols?.src ?? []), 'file'],
  },
  // Dropped with what's in them, which would otherwise be left as text.
  strip: ['script', 'style'],
};

/** Sanitizing comes last: it's what makes the parsed HTML safe to draw. */
const REHYPE_PLUGINS: RehypePlugins = [rehypeRaw, [rehypeSanitize, SCHEMA]];

/**
 * A Markdown file drawn as a document, with the HTML in it that GitHub would
 * draw (READMEs center their titles and size their pictures with it). In a
 * module of its own for the HTML parser, loaded with the first one shown.
 */
export default function MarkdownDocument({ text, className }: { text: string; className?: string }) {
  return <Markdown text={text} asDocument rehypePlugins={REHYPE_PLUGINS} className={className} />;
}
