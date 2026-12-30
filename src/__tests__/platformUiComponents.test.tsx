import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PricingAndBillingView } from '../components/PricingAndBillingView';
import { StudentVerificationView } from '../components/StudentVerificationView';
import { EmployerPortalView } from '../components/EmployerPortalView';
import { PartnersView } from '../components/PartnersView';
import { OpportunityCard } from '../components/OpportunityCard';
import type { Opportunity } from '../types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Monetization, Student, Employer, Partners & Sponsored Label UI Components', () => {
  it('renders Free (R0), Student (R29.99), and Plus (R44.99) ZAR plans with daily and 30-day allowances', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));

    render(
      <PricingAndBillingView
        signedInEmail={null}
        onOpenAccountSync={vi.fn()}
        onOpenStudentVerification={vi.fn()}
        onOpenDiscover={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('HuntGrid Plus')).toBeTruthy();
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('Free Plan');
    expect(text).toContain('R0');
    expect(text).toContain('HuntGrid Student');
    expect(text).toContain('R29.99');
    expect(text).toContain('HuntGrid Plus');
    expect(text).toContain('R44.99');
    expect(text).toContain('Midnight SAST');
    expect(text).not.toMatch(/Hunter Pass|Pro Career|R49\/mo|R99\/mo/i);
  });

  it('renders POPIA disclosure on StudentVerificationView and independent verification notice on EmployerPortalView', async () => {
    render(
      <StudentVerificationView
        signedInEmail={null}
        onOpenAccountSync={vi.fn()}
        onOpenPricing={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/POPIA Document Handling Notice/i);
    });
    expect(document.body.textContent).toMatch(/never sent to DeepSeek/i);

    cleanup();

    render(
      <EmployerPortalView
        signedInEmail={null}
        onOpenAccountSync={vi.fn()}
      />
    );
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/Hire on HuntGrid/i);
    });
    expect(document.body.textContent).toMatch(/cannot purchase legitimacy/i);
  });

  it('renders referral disclosure on PartnersView', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, partners: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    render(<PartnersView />);
    await waitFor(() => {
      expect(screen.getByText(/No active partner campaigns configured yet/i)).toBeTruthy();
    });
    expect(document.body.textContent).toMatch(/Referral Disclosure/i);
  });

  it('clearly labels Sponsored and Urgent Recruitment placements on OpportunityCard', () => {
    const sponsoredOpp: Opportunity = {
      id: 'emp-vac-1',
      title: 'Regional Logistics Coordinator',
      organization: 'KZN Freight Co',
      organizationLogoUrl: null,
      category: 'Job',
      countryCode: 'ZA',
      countryName: 'South Africa',
      region: 'KwaZulu-Natal',
      city: 'Durban',
      workMode: 'onsite',
      remoteEligibility: [],
      experienceLevel: 'junior-1-2',
      disabilityFriendly: null,
      visaSponsorship: null,
      compensation: {
        minAmount: 16000,
        maxAmount: 21000,
        currency: 'ZAR',
        interval: 'monthly',
        rawText: 'ZAR 16000-21000/mo',
        isDisclosed: true,
      },
      postedAtIso: new Date().toISOString(),
      closingAtIso: null,
      postedDaysAgo: 0,
      listingStatus: 'new',
      description: 'Coordinate daily fleet schedules across KwaZulu-Natal.',
      highlights: [],
      requiredSkills: ['Logistics'],
      qualifications: [],
      languages: ['English'],
      provenance: {
        sourceId: 'huntgrid-employer-direct',
        sourceName: 'HuntGrid Direct Employer',
        sourceCategory: 'employer-ats',
        accessStatus: 'live-api',
        listingUrl: 'https://kznfreight.co.za/jobs/1',
        directApplyUrl: 'https://kznfreight.co.za/jobs/1',
        attributionLabel: 'Sponsored · Verified HuntGrid Employer Listing',
        attributionUrl: 'https://kznfreight.co.za',
        fetchedAtIso: new Date().toISOString(),
        postedAtIso: new Date().toISOString(),
        closingAtIso: null,
        rawExternalId: '1',
        dedupeKey: 'kzn::1',
        mergedFromSources: [],
      },
      trust: {
        tier: 'verified-official',
        score: 92,
        signals: ['Independently verified employer'],
        warnings: [],
        isSuspicious: false,
        requiresManualVerification: false,
        isSocialOrUnverifiedSource: false,
      },
      freshnessNotes: [],
      isUserSubmitted: false,
      isSponsored: true,
      isUrgent: true,
      employerVerified: true,
    };

    render(
      <OpportunityCard
        opportunity={sponsoredOpp}
        targetCurrency="ZAR"
        onOpenDetail={vi.fn()}
        onSaveToggle={vi.fn()}
      />
    );

    expect(screen.getByText('Sponsored')).toBeTruthy();
    expect(screen.getByText('Urgent Recruitment')).toBeTruthy();
    expect(screen.getByText('Verified Employer')).toBeTruthy();
  });
});
