import { useEffect, useState } from 'react';
import { ExternalLink, Handshake, Info } from 'lucide-react';
import {
  fetchPublicPartners,
  trackPartnerClick,
  type PublicPartner,
} from '../services/platformApi';
import { EmptyState, SectionHeader, Sheet } from './ui/EditorialPrimitives';

export function PartnersView() {
  const [partners, setPartners] = useState<PublicPartner[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void fetchPublicPartners().then((list) => {
      setPartners(list);
      setLoading(false);
    });
  }, []);

  const handleOpenPartner = async (partner: PublicPartner) => {
    const res = await trackPartnerClick(partner.id, window.location.pathname);
    const url = res.outboundUrl || partner.destinationUrl;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="page-container" style={{ maxWidth: '1160px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <SectionHeader
        kicker="Career Development · Transparent Referral Partnerships"
        title="Training, Certification & Career Partners"
        subtitle="Optional training providers, skills assessments, and career partners configured by HuntGrid administrators. Ordinary job discovery never requires purchasing any partner service."
      />

      <Sheet subtle ariaLabel="Referral disclosure">
        <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', fontSize: '13.5px' }}>
          <Info size={16} color="var(--accent)" style={{ flexShrink: 0, marginTop: '2px' }} aria-hidden="true" />
          <span>
            <strong>Referral Disclosure:</strong> Links on this page are clearly labelled partner
            referrals. HuntGrid may receive a referral commission if you enrol or purchase through a
            partner link. Paid partnerships are never disguised as independent organic job
            recommendations.
          </span>
        </div>
      </Sheet>

      {loading ? (
        <div style={{ fontSize: '13.5px', color: 'var(--ink-secondary)' }}>Loading approved partners...</div>
      ) : partners.length === 0 ? (
        <EmptyState
          icon={<Handshake size={20} />}
          title="No active partner campaigns configured yet"
          description="Administrators can add verified training, certification, and career development partners from the Admin Control Centre."
        />
      ) : (
        <div className="grid-3">
          {partners.map((partner) => (
            <article key={partner.id} className="sheet" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: '12px' }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                  <h3 style={{ fontSize: '17px', fontWeight: 700, margin: 0 }}>{partner.name}</h3>
                  <span className="badge">Referral Partner</span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-muted)', marginTop: '4px' }}>
                  {partner.category.replace(/_/g, ' ')}
                </div>
                <p style={{ fontSize: '13.5px', color: 'var(--ink-secondary)', margin: '8px 0' }}>
                  {partner.description}
                </p>
                <p style={{ fontSize: '11.5px', color: 'var(--ink-muted)', margin: 0 }}>
                  {partner.disclosureText}
                </p>
              </div>

              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleOpenPartner(partner)}
              >
                <span>Visit Partner</span>
                <ExternalLink size={14} aria-hidden="true" />
              </button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
