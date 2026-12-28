import { useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Copy, ExternalLink, Fingerprint } from 'lucide-react';

import { Skeleton } from '@/components/ui/skeleton';
import {
  didDocumentUrl,
  didKeyDocument,
  didLinkUrl,
  didWebHost,
  parseDid,
  parseDidKey,
  parseMultikey,
  resolveDid,
  serviceEndpoints,
  type DidDocument,
  type DidResolution,
  type Multikey,
  type ParsedDid,
} from '@/lib/did';
import { cn } from '@/lib/utils';
import { EmptyState, PillButton, StatusPill, ToolButton } from '@/shared/appChrome';
import { focusRing, toolIcon } from '@/shared/appChromeStyles';
import { PanelGroup, PanelRow } from '@/shared/panelWindow';

/**
 * A `did:` link in the Web Browser: what the identifier is, and what its
 * document says (src/lib/did.ts). A did:key is read from the link itself, a
 * did:web's and did:plc's document is fetched, and a DID of any other method
 * gets a page saying Din can't look it up. An internal page, painted over the
 * tab's parked surface like about:preferences.
 */
export function DidPage({ uri, onOpen }: { uri: string; onOpen: (url: string) => void }) {
  const parsed = useMemo(() => parseDid(uri), [uri]);

  let title = 'Decentralized identifier';
  let body: ReactNode;
  if (!parsed) {
    title = 'Not a valid DID';
    body = (
      <EmptyState>
        A decentralized identifier is did:, the name of a method and an identifier, like did:web:example.com.
      </EmptyState>
    );
  } else if (parsed.method === 'key') {
    const found = parseDidKey(parsed);
    title = found ? `${found.key.type} public key` : 'Public key';
    body = found ? (
      <KeyDetails parsed={parsed} multibase={found.multibase} multikey={found.key} onOpen={onOpen} />
    ) : (
      <EmptyState>This did:key isn't a public key Din can read. Part of it may be missing, or its type may be a newer one.</EmptyState>
    );
  } else if (parsed.method === 'web' || parsed.method === 'plc') {
    title = didWebHost(parsed) ?? (parsed.method === 'plc' ? 'PLC identifier' : 'Web identifier');
    body = didDocumentUrl(parsed) ? (
      <Resolved key={parsed.did} parsed={parsed} onOpen={onOpen} />
    ) : (
      <EmptyState>
        {parsed.method === 'plc'
          ? 'This isn’t a valid did:plc: its identifier is 24 letters and digits. Part of it may be missing.'
          : 'This did:web doesn’t name a public domain, so there’s nowhere to look for its document.'}
      </EmptyState>
    );
  } else {
    body = (
      <>
        <PanelGroup label="Identifier">
          <PanelRow label="Method" detail={parsed.method} />
          <ValueRow label="Identifier" value={parsed.id} />
        </PanelGroup>
        <EmptyState title={`Din can’t look up did:${parsed.method} identifiers`}>
          Each DID method keeps its documents somewhere else. Din reads did:key, did:web and did:plc.
        </EmptyState>
      </>
    );
  }

  return (
    // Opaque: the surface underneath is a white about:blank.
    <div className="absolute inset-0 overflow-auto bg-background px-6 py-12 text-foreground">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6 [&>*]:shrink-0">
        <header className="flex items-center gap-4">
          <div className="grid size-12 shrink-0 place-items-center rounded-full bg-pigment text-primary-foreground clay-pigment">
            <Fingerprint className="size-6" strokeWidth={1.75} aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="font-[family-name:var(--font-title)] text-2xl font-semibold tracking-tight break-words">{title}</h1>
            {/* A post-quantum did:key runs to thousands of characters; Copy has it all. */}
            <p className="line-clamp-3 font-mono text-sm break-all text-muted-foreground">{parsed?.did ?? uri}</p>
          </div>
          <CopyButton label="Copy DID" value={parsed?.did ?? uri} />
        </header>
        {body}
      </div>
    </div>
  );
}

/** A did:key: the key it is, and the document that stands for it. */
function KeyDetails({
  parsed,
  multibase,
  multikey,
  onOpen,
}: {
  parsed: ParsedDid;
  multibase: string;
  multikey: Multikey;
  onOpen: (url: string) => void;
}) {
  const { npub } = multikey;
  const json = JSON.stringify(didKeyDocument(parsed.did, multibase, multikey), null, 2);
  return (
    <>
      <PanelGroup heading="Key" note="A did:key is the public key itself, so there’s nothing to look up, and it can never change.">
        <PanelRow label="Type" detail={multikey.type} />
        <PanelRow label="Used for" detail={multikey.encryption ? 'Encrypting to its owner' : 'Checking its owner’s signatures'} />
        <ValueRow label="Public key (hex)" value={multikey.hex} />
        {npub && <ValueRow label="As a Nostr key" value={npub} href={`nostr:${npub}`} onOpen={onOpen} />}
      </PanelGroup>
      <DocumentSource json={json} />
    </>
  );
}

/** A DID whose document is published somewhere: fetched, then laid out. */
function Resolved({ parsed, onOpen }: { parsed: ParsedDid; onOpen: (url: string) => void }) {
  const { data, isPending, isFetching, refetch } = useQuery({
    queryKey: ['did-document', parsed.did],
    queryFn: ({ signal }) => resolveDid(parsed, signal),
    retry: 1,
    gcTime: 5 * 60_000,
  });

  if (isPending) {
    return (
      <div className="space-y-3 rounded-xl bg-card p-4 clay" role="status" aria-label="Looking up its document">
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (data?.status === 'found') {
    return (
      <>
        <DocumentDetails parsed={parsed} document={data.document} onOpen={onOpen} />
        <DocumentSource json={data.json} />
      </>
    );
  }
  return (
    <EmptyState
      title={data ? undefined : 'Couldn’t reach its document'}
      action={
        <PillButton disabled={isFetching} onClick={() => void refetch()}>
          Try Again
        </PillButton>
      }
    >
      {problem(data?.status, parsed)}
    </EmptyState>
  );
}

function problem(status: Exclude<DidResolution['status'], 'found'> | undefined, parsed: ParsedDid): string {
  const where = didWebHost(parsed) ?? 'The PLC directory';
  switch (status) {
    case 'missing':
      return `${where} has no document for this DID.`;
    case 'deactivated':
      return 'This DID was deactivated by its owner.';
    case 'unreadable':
      return `What ${didWebHost(parsed) ?? 'the PLC directory'} sent for this DID isn’t a DID document.`;
    case 'mismatch':
      return `The document ${didWebHost(parsed) ?? 'the PLC directory'} sent is about another DID, so it can’t be trusted for this one.`;
    default:
      return `${where} didn’t answer as it should. It may be down, or you may be offline.`;
  }
}

/** What a document says: other names, keys and services. */
function DocumentDetails({ parsed, document, onOpen }: { parsed: ParsedDid; document: DidDocument; onOpen: (url: string) => void }) {
  const { alsoKnownAs, verificationMethod, service } = document;
  // Ids may leave the DID off (`#atproto_pds`), and a link may name one of them.
  const nameOf = (id: string) => (id.startsWith(`${document.id}#`) ? id.slice(document.id.length) : id);
  const linked = (id: string) => parsed.fragment !== null && nameOf(id) === `#${parsed.fragment}`;
  const onBluesky =
    alsoKnownAs.some((name) => name.startsWith('at://')) && service.some((s) => nameOf(s.id) === '#atproto_pds');

  return (
    <>
      {onBluesky && (
        <div>
          <PillButton variant="primary" onClick={() => onOpen(`https://bsky.app/profile/${parsed.did}`)}>
            <ExternalLink aria-hidden />
            View on Bluesky
          </PillButton>
        </div>
      )}
      {alsoKnownAs.length > 0 && (
        <PanelGroup heading="Also known as" note="Names this DID claims. Din hasn’t checked that they claim it back.">
          {alsoKnownAs.map((name, i) => (
            <ValueRow key={i} value={name.startsWith('at://') ? `@${name.slice(5)}` : name} href={didLinkUrl(name)} onOpen={onOpen} />
          ))}
        </PanelGroup>
      )}
      {verificationMethod.length > 0 && (
        <PanelGroup heading="Keys">
          {verificationMethod.map((method, i) => {
            const type = parseMultikey(method.publicKeyMultibase)?.type;
            return (
              <ValueRow
                key={i}
                label={nameOf(method.id)}
                pill={type ?? method.type}
                value={method.publicKeyMultibase || method.type}
                linked={linked(method.id)}
              />
            );
          })}
        </PanelGroup>
      )}
      {service.length > 0 && (
        <PanelGroup heading="Services">
          {service.flatMap((entry, i) =>
            serviceEndpoints(entry.serviceEndpoint).map((endpoint, j) => (
              <ValueRow
                key={`${i}-${j}`}
                label={nameOf(entry.id)}
                pill={entry.type}
                value={endpoint}
                href={didLinkUrl(endpoint)}
                onOpen={onOpen}
                linked={linked(entry.id)}
              />
            )),
          )}
        </PanelGroup>
      )}
      {alsoKnownAs.length + verificationMethod.length + service.length === 0 && (
        <EmptyState>Its document lists no names, keys or services.</EmptyState>
      )}
    </>
  );
}

/** A value to read and copy, or, where it's an address (`href`), to open. */
function ValueRow({
  label,
  pill,
  value,
  href,
  onOpen,
  linked,
}: {
  label?: string;
  pill?: string;
  value: string;
  href?: string | null;
  onOpen?: (url: string) => void;
  /** The link the page is for names this one. */
  linked?: boolean;
}) {
  const shown = (
    <span className="line-clamp-4 font-mono text-xs break-all">
      {href && onOpen ? (
        <button
          type="button"
          onClick={() => onOpen(href)}
          className={cn('rounded-sm text-left break-all text-ink-accent hover:underline', focusRing)}
        >
          {value}
        </button>
      ) : (
        value
      )}
    </span>
  );
  return (
    <PanelRow
      className={linked ? 'bg-selected' : undefined}
      label={
        label ? (
          <span className="flex flex-wrap items-center gap-2">
            <span className="break-all">{label}</span>
            {pill && <StatusPill>{pill}</StatusPill>}
          </span>
        ) : (
          shown
        )
      }
      detail={label ? shown : undefined}
    >
      <CopyButton label={label ? `Copy ${label}` : 'Copy'} value={value} />
    </PanelRow>
  );
}

/** The document itself, folded away. */
function DocumentSource({ json }: { json: string }) {
  return (
    <details className="rounded-xl bg-card clay">
      <summary className={cn('cursor-default rounded-xl px-4 py-3 text-sm font-medium', focusRing)}>DID Document</summary>
      <div className="relative px-4 pb-4">
        <pre className="overflow-x-auto pr-10 font-mono text-xs leading-relaxed select-text">{json}</pre>
        <div className="absolute top-0 right-2">
          <CopyButton label="Copy document" value={json} />
        </div>
      </div>
    </details>
  );
}

function CopyButton({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };
  return (
    <ToolButton label={copied ? 'Copied' : label} onClick={copy}>
      {copied ? <Check {...toolIcon} aria-hidden /> : <Copy {...toolIcon} aria-hidden />}
    </ToolButton>
  );
}
