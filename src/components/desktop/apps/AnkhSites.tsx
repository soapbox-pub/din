import { useSyncExternalStore } from 'react';
import { Ban, Globe, Unplug } from 'lucide-react';

import { ago, summary } from '@/components/desktop/apps/connectedApps';
import { ConnectedAppRow as Row, RuleRows, Tile, type RuleRow } from '@/components/desktop/apps/ConnectedAppRow';
import { AnkhAvatar } from '@/components/auth/AnkhPerson';
import { Button } from '@/components/ui/button';
import { ContextMenuItem } from '@/components/ui/context-menu';
import { useAnkhProfile } from '@/hooks/useAnkh';
import { useSiteIdentity } from '@/hooks/useSiteIdentity';
import { shortIdentity } from '@/lib/ankh';
import { describeRule } from '@/lib/ankhSigner/labels';
import { getAnkhSites, onAnkhSitesChanged, removeRule, removeSite, type AnkhSite, type Rule } from '@/lib/ankhSigner/sites';
import { AppIcon } from '@/shared/AppIcon';
import { settingsGroup } from '@/shared/settingsChromeStyles';
import { SettingsSubHeading } from '@/shared/settingsSection';

/**
 * Settings → Connected apps: the sites that use the user's Ankh accounts
 * (window.ankh), with what each may do without asking. As with Nostr's,
 * things can only be taken away here.
 */
export default function AnkhSites() {
  const sites = useSyncExternalStore(onAnkhSitesChanged, getAnkhSites);
  return (
    <div className="space-y-2">
      <SettingsSubHeading>Sites with your Ankh accounts</SettingsSubHeading>
      <div className={settingsGroup}>
        {Object.entries(sites)
          .sort(([, a], [, b]) => b.lastSeen - a.lastSeen)
          .map(([origin, site]) => (
            <AnkhSiteRow key={origin} origin={origin} site={site} />
          ))}
      </div>
    </div>
  );
}

const rowsOf = (rules: Rule[], origin: string, identity: string): RuleRow[] =>
  rules.map((rule) => ({
    key: JSON.stringify(rule),
    label: describeRule(rule),
    decision: rule.refuse ? 'deny' : 'allow',
    forget: () => removeRule(origin, identity, rule),
  }));

function AnkhSiteRow({ origin, site }: { origin: string; site: AnkhSite }) {
  const { name, icon } = useSiteIdentity(origin);
  const blocked = site.blocked === true;
  // One that a site gave back is kept only for what the user refused it.
  const held = Object.entries(site.identities).filter(([, { gone }]) => !gone);
  const rules = held.flatMap(([identity, h]) => rowsOf(h.rules, origin, identity));
  const label = blocked ? 'Unblock' : held.length > 0 ? 'Disconnect' : 'Forget';
  const about = blocked ? 'Blocked' : held.length > 0 ? summary(rules) : 'Not connected any more';
  return (
    <Row
      icon={
        blocked ? (
          <Tile><Ban className="size-4.5" strokeWidth={1.75} /></Tile>
        ) : icon ? (
          <AppIcon icon={icon} className="size-9 rounded-lg" />
        ) : (
          <Tile><Globe className="size-4.5" strokeWidth={1.75} /></Tile>
        )
      }
      title={name}
      subtitle={`${about} · ${ago(site.lastSeen)}`}
      menu={
        <ContextMenuItem variant={blocked ? 'default' : 'destructive'} onSelect={() => removeSite(origin)}>
          {blocked ? <Ban aria-hidden /> : <Unplug aria-hidden />}
          {label}
        </ContextMenuItem>
      }
    >
      <p className="break-all text-xs text-muted-foreground">{origin}</p>
      {held.map(([identity, { rules: ofOne }]) => (
        <div key={identity} className="space-y-1">
          <div className="flex items-center gap-2">
            <Account identity={identity} />
            {held.length > 1 && (
              <Button variant="ghost" size="sm" onClick={() => removeSite(origin, identity)}>
                Disconnect
              </Button>
            )}
          </div>
          <RuleRows rows={rowsOf(ofOne, origin, identity)} />
        </div>
      ))}
      <Button variant="outline" size="sm" onClick={() => removeSite(origin)}>
        {label}
      </Button>
    </Row>
  );
}

function Account({ identity }: { identity: string }) {
  const { name } = useAnkhProfile(identity);
  return (
    <p className="flex min-w-0 flex-1 items-center gap-2 text-sm" title={identity}>
      <AnkhAvatar identity={identity} className="size-5" fallbackClassName="text-[10px]" />
      <bdi className="truncate">{name}</bdi>
      <span className="shrink-0 text-xs text-muted-foreground">{shortIdentity(identity)}</span>
    </p>
  );
}
