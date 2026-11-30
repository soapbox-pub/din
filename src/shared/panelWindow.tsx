import { useLayoutEffect, useId, type ComponentProps, type ComponentType, type ReactNode, type Ref } from 'react';
import { ArrowLeft, ChevronRight, X } from 'lucide-react';
import { useDin, WindowControls, WindowDragRegion } from '@/sdk/react';
import { cn } from '@/lib/utils';
import { ContentPane, PillButton } from './appChrome';
import { focusRing } from './appChromeStyles';
import { PanelLookContext, usePanelLook, type PanelLook } from './panelLook';
import { bundledIconProps } from './iconSizes';
import { SettingsToken } from './settingsChrome';
import { settingsGroup, settingsRowButton } from './settingsChromeStyles';

/*
 * Din's windows for what's more than a quick question: an app's settings, a
 * form, a file's properties, an app's info, an import. App Info is the
 * model, after macOS's panels: a 48px title bar with the window's icon and
 * name on the window's frosted frame, the content on a solid, rounded pane
 * inset from it, in a centered column of grouped rows (a label and what it
 * says on the left, its control on the right), and the window's buttons at
 * the pane's foot, the default one last. `look="windows"` dresses the same
 * window as Windows 7 did its dialogs, for apps that look like Windows (the
 * office suite): a pale Aero title bar, a white body and a gray strip of
 * buttons, with the same parts inside.
 *
 * It's for the desktop's windows and apps' alike: an app's use window.din's
 * title bar parts, and a desktop-drawn window passes its own (`region`,
 * `controls`), as `SidebarTitle` takes them.
 */

const WIDTHS = {
  /** A form or a page of settings: 576px at most, centered. */
  normal: 'max-w-xl',
  /** A wider form (a rule's conditions, a table). */
  wide: 'max-w-3xl',
  /** The whole pane (an editor). */
  full: 'max-w-none',
};

/** The window's icon in its title bar: an app's bundled icon by path, or anything drawn. */
function TitleIcon({ icon, size }: { icon: ReactNode; size: 'mac' | 'windows' }) {
  if (typeof icon !== 'string') return icon;
  const props = icon.startsWith('/icons/') ? bundledIconProps(icon) : { src: icon };
  return <img {...props} alt="" aria-hidden draggable={false} className={cn('shrink-0 object-contain', size === 'mac' ? 'size-5' : 'size-4')} />;
}

export interface PanelWindowProps {
  /** The window's name, in its title bar. */
  title: ReactNode;
  /** Its icon beside the title: the app's icon (a path under /icons/, or a URL), or anything drawn. */
  icon?: ReactNode;
  /** Words under the title bar, above the content. */
  description?: ReactNode;
  /** The window's buttons, along the pane's foot: Cancel, then the default one last. */
  footer?: ReactNode;
  /** How wide the content's column runs. */
  width?: keyof typeof WIDTHS;
  /** `windows` dresses it as a Windows 7 dialog. */
  look?: PanelLook;
  /** Classes for the content's column. */
  className?: string;
  /** What drags the window: window.din's (an app's) unless the desktop draws it and passes its own. */
  region?: ComponentType<ComponentProps<'div'>>;
  /** The window's controls: window.din's unless the desktop draws it and passes its own. */
  controls?: ReactNode;
  /** Keys pressed in the content (a page's Backspace to go back). */
  onKeyDown?: ComponentProps<'div'>['onKeyDown'];
  /** Ends the content's scroll at its top again when this changes (a page turned). */
  pageKey?: string;
  /** The content is laid on the pane as it is, scrolling and padding itself (a chooser, a prompt). */
  bare?: boolean;
  children: ReactNode;
}

/**
 * In an app's window, the window's title bar is the panel's own: an app
 * whose manifest has the desktop draw its frame (`standard`) would
 * otherwise show two.
 */
function OwnTitleBar() {
  const din = useDin();
  useLayoutEffect(() => din.window.setChrome({ frame: 'custom' }), [din]);
  return null;
}

/**
 * A window of its own for a form, settings or details, as App Info is
 * (see the top of this file).
 */
export function PanelWindow({
  title,
  icon,
  description,
  footer,
  width = 'normal',
  look = 'mac',
  className,
  region: Region = WindowDragRegion,
  controls = <WindowControls />,
  onKeyDown,
  pageKey,
  bare,
  children,
}: PanelWindowProps) {
  // An app's (the region is window.din's); the desktop's draw their own header.
  const ownTitleBar = Region === WindowDragRegion ? <OwnTitleBar /> : null;
  const column = bare ? children : (
    <div key={pageKey} className={cn('mx-auto flex w-full flex-col gap-4 [&>*]:shrink-0', WIDTHS[width], look === 'mac' ? 'p-4' : 'px-4 py-3', className)}>
      {description && <p className={cn('px-1', look === 'mac' ? 'text-sm text-muted-foreground' : 'text-[13px] text-[#1b1b1b]')}>{description}</p>}
      {children}
    </div>
  );

  if (look === 'windows') {
    return (
      <PanelLookContext.Provider value="windows">
        {ownTitleBar}
        <div
          className="flex h-full w-full flex-col bg-[linear-gradient(#cddff3,#b4cbe8_28px,#c3d6ee)] px-1.5 pb-1.5 text-[13px] text-[#1b1b1b] [color-scheme:light]"
          style={{ fontFamily: "'Inter Variable', 'Segoe UI', system-ui, sans-serif" }}
        >
          <Region className="flex h-9 shrink-0 items-center gap-2 pr-0.5 pl-1.5">
            {icon && <TitleIcon icon={icon} size="windows" />}
            <h1 className="min-w-0 flex-1 truncate text-[13px] font-normal [text-shadow:0_0_8px_#fff,0_0_3px_#fff]">{title}</h1>
            {controls}
          </Region>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden border border-[#8ea4c1] bg-white">
            {bare ? (
              column
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto select-text" onKeyDown={onKeyDown}>
                {column}
              </div>
            )}
            {footer && <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[#dfdfdf] bg-[#f0f0f0] px-3 py-2.5">{footer}</div>}
          </div>
        </div>
      </PanelLookContext.Provider>
    );
  }

  return (
    <PanelLookContext.Provider value="mac">
      {ownTitleBar}
      <div className="flex h-full w-full flex-col text-foreground">
        {/* As App Info's and Settings': the title bar is the window's
            frosted frame, and the content sits in it on a solid, rounded pane. */}
        <Region className="flex h-12 shrink-0 items-center gap-2 pr-3 pl-4">
          {icon && <TitleIcon icon={icon} size="mac" />}
          <h1 className="min-w-0 flex-1 truncate font-[family-name:var(--font-title)] text-sm font-medium text-foreground/90">{title}</h1>
          {controls}
        </Region>
        <ContentPane className="ml-2">
          {/* What's in it scrolls, never squeezed to fit a short window. */}
          {bare ? (
            column
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" onKeyDown={onKeyDown}>
              {column}
            </div>
          )}
          {footer && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-4 pt-1 pb-4">{footer}</div>}
        </ContentPane>
      </div>
    </PanelLookContext.Provider>
  );
}

/**
 * A button of a PanelWindow's footer, in its look: a capsule (the default
 * one the theme's color), or Windows' gray button (the default one ringed).
 */
export function PanelButton({
  variant = 'outline',
  size = 'md',
  className,
  ref,
  ...props
}: ComponentProps<'button'> & { variant?: 'outline' | 'primary' | 'destructive'; size?: 'md' | 'sm'; ref?: Ref<HTMLButtonElement> }) {
  const look = usePanelLook();
  if (look === 'windows') {
    return (
      <button
        ref={ref}
        type="button"
        {...props}
        className={cn(
          'inline-flex min-w-[75px] items-center justify-center gap-1.5 rounded-[3px] border border-[#707070] bg-[linear-gradient(#f2f2f2,#ebebeb_45%,#dddddd_50%,#cfcfcf)] px-3 text-[13px] text-[#1b1b1b] [&_svg]:size-3.5',
          'hover:border-[#3c7fb1] hover:bg-[linear-gradient(#eaf6fd,#d9f0fc_45%,#bee6fd_50%,#a7d9f5)] active:border-[#2c628b] active:bg-[linear-gradient(#e5f4fc,#c4e5f6_45%,#98d1ef_50%,#68b3db)]',
          'outline-none focus-visible:ring-1 focus-visible:ring-[#3c7fb1] focus-visible:ring-offset-1 disabled:pointer-events-none disabled:opacity-50',
          size === 'md' ? 'h-7' : 'h-6 min-w-0 text-[12px]',
          variant === 'primary' && 'border-[#3c7fb1] shadow-[inset_0_0_0_1px_#a6d8f5]',
          variant === 'destructive' && 'text-[#a4262c]',
          className,
        )}
      />
    );
  }
  if (variant === 'destructive') {
    return (
      <PillButton
        ref={ref}
        size={size}
        {...props}
        className={cn('border-transparent bg-destructive text-white hover:bg-destructive/90', className)}
      />
    );
  }
  return <PillButton ref={ref} variant={variant} size={size} {...props} className={className} />;
}

/**
 * A group of rows on a surface of its own, parted by inset hairlines (each
 * child a row), with an optional heading above it and a note under it.
 * Windows' look draws it as a group box.
 */
export function PanelGroup({
  heading,
  note,
  label,
  className,
  children,
}: {
  heading?: ReactNode;
  note?: ReactNode;
  /** Its accessible name, when it has no heading. */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  const look = usePanelLook();
  const id = useId();
  if (look === 'windows') {
    return (
      <fieldset aria-label={label} className={cn('flex flex-col gap-1 rounded-[3px] border border-[#d5dfe5] px-3 pt-1 pb-2', className)}>
        {heading && <legend className="px-1 text-[13px] text-[#1e3287]">{heading}</legend>}
        {children}
        {note && <p className="pt-1 text-[12px] text-[#5a5a5a]">{note}</p>}
      </fieldset>
    );
  }
  return (
    <section aria-labelledby={heading ? id : undefined} aria-label={heading ? undefined : label} className="flex flex-col gap-2">
      {heading && (
        <h2 id={id} className="px-1 font-[family-name:var(--font-title)] text-[15px] font-semibold text-foreground">
          {heading}
        </h2>
      )}
      <div className={cn(settingsGroup, className)}>{children}</div>
      {note && <PanelNote>{note}</PanelNote>}
    </section>
  );
}

/** Words under a group, or between them. */
export function PanelNote({ className, children }: { className?: string; children: ReactNode }) {
  const look = usePanelLook();
  return <p className={cn('px-1', look === 'mac' ? 'text-xs text-muted-foreground' : 'text-[12px] text-[#5a5a5a]', className)}>{children}</p>;
}

/**
 * A row of a group: an optional icon in a clay token, what it is (`label`)
 * and what it says (`detail`), and a control at its end (`children`). With
 * `htmlFor`, clicking the label works the control.
 */
export function PanelRow({
  icon,
  label,
  detail,
  htmlFor,
  className,
  children,
}: {
  icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
  label: ReactNode;
  detail?: ReactNode;
  htmlFor?: string;
  className?: string;
  children?: ReactNode;
}) {
  const look = usePanelLook();
  const Label = htmlFor ? 'label' : 'div';
  if (look === 'windows') {
    return (
      <div className={cn('flex min-h-8 items-center gap-3 py-1', className)}>
        <Label htmlFor={htmlFor} className="min-w-0 flex-1">
          <span className="block">{label}</span>
          {detail && <span className="block break-words text-[12px] text-[#5a5a5a]">{detail}</span>}
        </Label>
        {children}
      </div>
    );
  }
  return (
    <div className={cn('flex min-h-14 items-center gap-3 px-4 py-2.5', className)}>
      {icon && <SettingsToken icon={icon} />}
      <Label htmlFor={htmlFor} className="min-w-0 flex-1">
        <span className="block text-sm text-foreground">{label}</span>
        {detail && <span className="block break-words text-xs text-muted-foreground">{detail}</span>}
      </Label>
      {children}
    </div>
  );
}

/**
 * A row of a group with a field the row's width under its label (a name,
 * an address, a long text), and a hint under the field.
 */
export function PanelField({
  id,
  label,
  hint,
  className,
  children,
}: {
  /** The field's id, so the label names it. */
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const look = usePanelLook();
  if (look === 'windows') {
    return (
      <div className={cn('flex flex-col gap-1 py-1', className)}>
        <label htmlFor={id}>{label}</label>
        {children}
        {hint && <p className="text-[12px] text-[#5a5a5a]">{hint}</p>}
      </div>
    );
  }
  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 px-4 py-3',
        // A field under its label is a field to fill in, filled as any is,
        // not one a group's row leaves clear (settingsGroup).
        '[&_[data-slot=input]]:bg-foreground/[0.06]! [&_[data-slot=input]:focus-visible]:bg-foreground/[0.06]! [&_[data-slot=input]:hover]:bg-foreground/[0.08]!',
        className,
      )}
    >
      <label htmlFor={id} className="text-sm font-medium text-foreground">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A row of a group that opens a page of its own: its name, how it stands, a chevron. */
export function PanelNavRow({ label, value, onClick }: { label: ReactNode; value?: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={cn(settingsRowButton, 'min-h-14')}>
      <span className="min-w-0 flex-1">
        <span className="block text-sm text-foreground">{label}</span>
        {value && <span className="block truncate text-xs text-muted-foreground">{value}</span>}
      </span>
      <ChevronRight className="size-4.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/**
 * The top of a panel about one thing: its icon (or picture), its name and a
 * line under it, centered, as App Info's app.
 */
export function PanelHero({ icon, title, subtitle, className }: { icon?: ReactNode; title: ReactNode; subtitle?: ReactNode; className?: string }) {
  return (
    <header className={cn('flex flex-col items-center gap-1.5 px-4 pt-4 text-center', className)}>
      {icon && <div className="mb-1 grid place-items-center [&>img]:size-20 [&>svg]:size-16">{icon}</div>}
      <h1 className="max-w-full break-words font-[family-name:var(--font-title)] text-2xl font-semibold">{title}</h1>
      {subtitle && <div className="max-w-full break-words text-sm text-muted-foreground">{subtitle}</div>}
    </header>
  );
}

/** A row of big round actions under a hero, as App Info's Open, Stop and Uninstall. */
export function PanelActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap justify-center gap-2">{children}</div>;
}

/** A big round action, for `PanelActions`. */
export function PanelAction({
  icon: Icon,
  label,
  onClick,
  disabled,
  destructive,
}: {
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'flex w-24 min-w-0 flex-col items-center gap-1.5 rounded-xl px-2 py-3 text-sm outline-none',
        'hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/60',
        'disabled:pointer-events-none disabled:opacity-40',
        destructive ? 'text-destructive' : 'text-foreground',
      )}
    >
      <span
        aria-hidden
        className={cn('grid size-10 place-items-center rounded-full clay', destructive ? 'bg-destructive/15' : 'bg-foreground/10 text-ink-accent')}
      >
        <Icon className="size-4.5" strokeWidth={1.75} />
      </span>
      {label}
    </button>
  );
}

/** A page's back arrow and name at its top, for a panel with pages (App Info's). */
export function PanelPageHeader({ title, onBack }: { title: ReactNode; onBack: () => void }) {
  return (
    <header className="-ml-2 flex items-center gap-1">
      <button
        type="button"
        aria-label="Back"
        title="Back"
        autoFocus
        onClick={onBack}
        className={cn('grid size-9 shrink-0 place-items-center rounded-full text-foreground hover:bg-foreground/[0.07]', focusRing)}
      >
        <ArrowLeft className="size-5" strokeWidth={1.75} aria-hidden />
      </button>
      <h2 className="min-w-0 truncate font-[family-name:var(--font-title)] text-xl font-semibold">{title}</h2>
    </header>
  );
}

/** What went wrong, said in the panel above its buttons. */
export function PanelError({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }) {
  const look = usePanelLook();
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 whitespace-pre-wrap break-words',
        look === 'mac' ? 'rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive' : 'border border-[#e8a2a2] bg-[#fde7e7] px-2 py-1.5 text-[12px] text-[#a4262c]',
      )}
    >
      <span className="min-w-0 flex-1">{children}</span>
      {onDismiss && (
        <button type="button" aria-label="Dismiss" onClick={onDismiss} className={cn('grid size-5 shrink-0 place-items-center rounded-full hover:bg-foreground/[0.07]', focusRing)}>
          <X className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}
