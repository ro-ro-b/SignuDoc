export type AgreementInput = {
  templateId: string;
  title: string;
  reference: string;
  from: string;
  to: string;
  sections: { heading: string; body: string }[];
  palette: "indigo" | "copper" | "forest";
  layout: "editorial" | "ledger" | "minimal";
};

export type AgreementTemplate = {
  id: string;
  name: string;
  description: string;
  category: "Commercial" | "Operations" | "Creative";
  initial: AgreementInput;
};

export const agreementLimits = {
  title: 160,
  reference: 60,
  party: 120,
  sectionHeading: 110,
  sectionBody: 4_000,
  minSections: 1,
  maxSections: 12,
  totalBody: 18_000,
} as const;

export const agreementTemplates: AgreementTemplate[] = [
  {
    id: "statement-of-work",
    name: "Statement of work",
    description:
      "Set the deliverables, milestones and price for a defined project.",
    category: "Commercial",
    initial: {
      templateId: "statement-of-work",
      title: "Storefront photography",
      reference: "SOW-028",
      from: "Saltbush Image Studio",
      to: "Banksia Housewares",
      palette: "indigo",
      layout: "editorial",
      sections: [
        {
          heading: "Project scope",
          body: "Photograph 12 homeware products at the studio in Sydney. Deliver one styled image and two detail images per product, supplied as colour-corrected JPEGs.",
        },
        {
          heading: "Schedule and feedback",
          body: "Banksia delivers samples by 8 February 2027. Saltbush delivers proofs by 15 February. One consolidated round of feedback is due within three business days, with final files due three business days later.",
        },
        {
          heading: "Project fee",
          body: "A$4,620 including GST. A$1,386 is due before the shoot. The balance is payable within 14 days of the final invoice.",
        },
        {
          heading: "Acceptance",
          body: "Each JPEG must be at least 3,000 pixels on its longest edge in sRGB. Banksia accepts the delivery once all 36 files meet that specification and match the approved proof selections.",
        },
      ],
    },
  },
  {
    id: "service-agreement",
    name: "Service agreement",
    description:
      "Agree the terms, fee and support boundaries for recurring services.",
    category: "Commercial",
    initial: {
      templateId: "service-agreement",
      title: "Online store maintenance",
      reference: "SA-017",
      from: "Kestrel Web Services",
      to: "Juniper Corner Books",
      palette: "indigo",
      layout: "minimal",
      sections: [
        {
          heading: "Services and hours",
          body: "Maintain the online shop, apply security updates monthly and test checkout after each update. Support is available 9 am–5 pm Sydney time on business days. Urgent checkout faults will be acknowledged within two business hours.",
        },
        {
          heading: "Term and fees",
          body: "Services begin 1 February 2027 and continue month to month. The fee is A$770 per month including GST, invoiced monthly in advance. Additional work needs written approval before it starts.",
        },
        {
          heading: "Access and confidentiality",
          body: "Juniper supplies an individual administrative account. Kestrel uses it solely to perform the services, keeps customer data confidential and returns or deletes its copies at the end of the engagement.",
        },
        {
          heading: "Ending the service",
          body: "Either party may give 30 days’ written notice. During that period, Kestrel hands over the latest backup and update log and helps Juniper remove Kestrel’s access.",
        },
      ],
    },
  },
  {
    id: "work-order",
    name: "Work order",
    description:
      "Authorise a specific job with a site, schedule and completion checks.",
    category: "Operations",
    initial: {
      templateId: "work-order",
      title: "Workshop lighting replacement",
      reference: "WO-241",
      from: "Marsh Electrical Services",
      to: "Wattle Joinery Co.",
      palette: "forest",
      layout: "ledger",
      sections: [
        {
          heading: "Site and timing",
          body: "Replace the lights in Workshop Bay 2 at Wattle Joinery’s Marrickville site on 18 February 2027, between 7 am and noon. Sign in with the site supervisor before starting.",
        },
        {
          heading: "Work authorised",
          body: "Remove six existing fittings, supply and install six 120 cm LED battens, test each fitting and dispose of the removed equipment.",
        },
        {
          heading: "Approved cost",
          body: "The fixed cost is A$2,310 including GST. Any additional work or interruption to another bay requires written approval before proceeding.",
        },
        {
          heading: "Completion",
          body: "Show the site supervisor all six fittings working. Submit the electrical safety certificate and two completion photographs with the invoice.",
        },
      ],
    },
  },
  {
    id: "change-order",
    name: "Change order",
    description:
      "Record an agreed change to the cost, scope or timing of existing work.",
    category: "Operations",
    initial: {
      templateId: "change-order",
      title: "Additional signage panels",
      reference: "CO-003",
      from: "Quay Signworks",
      to: "Penny Lane Pantry",
      palette: "copper",
      layout: "ledger",
      sections: [
        {
          heading: "Original agreement",
          body: "Change order 03 amends signage work order SW-112 dated 18 January 2027.",
        },
        {
          heading: "Approved change",
          body: "Add two 450 × 600 mm powder-coated directional panels with the same finish as the specification in SW-112. The client approves the revised layout by 12 February.",
        },
        {
          heading: "Cost and programme",
          body: "Add A$880 including GST, increasing the project total from A$5,720 to A$6,600 including GST. Move installation from 19 to 23 February 2027.",
        },
        {
          heading: "Effective approval",
          body: "On signature, this change becomes part of SW-112. The existing acceptance, warranty and invoicing terms apply.",
        },
      ],
    },
  },
  {
    id: "creative-approval",
    name: "Creative approval",
    description:
      "Approve an exact creative version and define where it can be used.",
    category: "Creative",
    initial: {
      templateId: "creative-approval",
      title: "Laneway Festival artwork approval",
      reference: "CA-014",
      from: "Ochre Type Studio",
      to: "Laneway Arts Collective",
      palette: "copper",
      layout: "editorial",
      sections: [
        {
          heading: "Artwork for approval",
          body: "Approve revision 4 of Laneway Festival poster LAF-27, supplied as LAF-27-poster-r4.pdf on 5 February 2027. Check sponsor names, venue details and the event date against the approved programme.",
        },
        {
          heading: "Approved use",
          body: "The collective may reproduce the approved poster for the March 2027 festival as a print poster, on the event website and on its own social accounts.",
        },
        {
          heading: "Production handover",
          body: "Following written approval, Ochre will supply PDF/X-4 press files and RGB web artwork within two business days. Additional crops or artwork edits require a separate quote.",
        },
      ],
    },
  },
  {
    id: "delivery-acceptance",
    name: "Delivery acceptance",
    description: "Record which revision was received, checked and accepted.",
    category: "Operations",
    initial: {
      templateId: "delivery-acceptance",
      title: "Catalogue data delivery acceptance",
      reference: "DA-032",
      from: "Bluegum Data Services",
      to: "Fernlight Home Co.",
      palette: "forest",
      layout: "minimal",
      sections: [
        {
          heading: "Delivery identified",
          body: "Record acceptance of revision 2 of the catalogue migration, delivered as Fernlight-catalogue-r2.csv on 25 February 2027 under work order FG-032.",
        },
        {
          heading: "Checks completed",
          body: "The file contains 250 product rows. All SKUs are unique, the required retail prices are in AUD and the first five rows have passed the staging import.",
        },
        {
          heading: "Outstanding items",
          body: "Two optional lifestyle image links are due on 4 March 2027. They remain open under FG-032 and do not prevent acceptance of this data delivery.",
        },
      ],
    },
  },
];
