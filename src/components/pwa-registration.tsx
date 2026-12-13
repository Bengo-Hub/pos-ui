'use client';

import { PwaInstallPrompt } from '@bengo-hub/shared-ui-lib/offline';
import { serviceAppName } from '@bengo-hub/shared-ui-lib/branding';
import { serviceBrandingFor } from '@bengo-hub/shared-ui-lib/tenant';
import { toast } from 'sonner';
import { useTenantBranding } from '@/providers/tenant-branding-provider';

const DISMISS_KEY = 'pos_pwa_install_dismissed_until';

async function requestPermissions(appName: string) {
  if ('Notification' in window && Notification.permission === 'default') {
    await Notification.requestPermission();
  }
  // A refusal is remembered and the cashier warned once (C13 item 12).
  const { ensurePersistentStorage } = await import('@/lib/sw/register-sync');
  await ensurePersistentStorage();
  if (navigator.mediaDevices?.getUserMedia) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true });
      s.getTracks().forEach((t) => t.stop());
    } catch { /* non-fatal */ }
  }
  toast.success(`${appName} installed!`);
}

export function PWARegistration() {
  const { tenant } = useTenantBranding();

  // The tenant-specific manifest link is emitted server-side via
  // generateMetadata in [orgSlug]/layout.tsx (and kept in sync on SPA nav by
  // ManifestInjector in org-shell), so the browser already has the correct
  // tenant manifest when evaluating install criteria and capturing the icon.

  // Same title as the header: the tenant's own POS name (Accounts > Branding) else
  // "<brand word> POS", e.g. "The Urban POS" (shared rule in shared-ui-lib branding).
  const appName = serviceAppName(tenant?.orgName, 'POS', 'Codevertex', serviceBrandingFor(tenant, 'pos'));

  return (
    <PwaInstallPrompt
      appName={appName}
      logoUrl={tenant?.logoUrl}
      tagline="Full offline support — orders, payments & drawer."
      dismissKey={DISMISS_KEY}
      onInstalled={() => requestPermissions(appName)}
    />
  );
}
