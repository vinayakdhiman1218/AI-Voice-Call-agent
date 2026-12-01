'use strict';
const bcrypt = require('bcryptjs');
const store = require('./store');
const logger = require('./utils/logger');

const DEMO = {
  email: 'demo@swantravels.in',
  password: 'demo1234',
  company: 'Swan Travels',
  slug: 'swan-travels',
  agentName: 'Swan Assistant',
  ownerName: 'Swan Travels Demo',
};

const GREETING =
  'Namaste! Swan Travels mein aapka swagat hai. Main Swan Assistant bol rahi hoon. ' +
  'Bataiye, aap kahan ghoomne ka plan kar rahe hain?';

const INSTRUCTIONS = `- Swan Travels sells domestic and international holiday packages, hotels, flights, cabs, visa help and travel insurance.
- Always quote the per-person price from the catalog and mention what is included.
- For custom trips, note the requirement and promise a callback with a tailored quote within one working day.
- Office is in Jalandhar, Punjab. Many callers speak Punjabi; match their language.
- Never promise a discount. Say the team can check current offers.`;

const KNOWLEDGE = `Swan Travels — about us
Family-run travel agency since 2009, based in Jalandhar, Punjab. IATA accredited.
Office hours: Monday to Saturday, 10am to 7pm. Closed on Sunday.
Phone: +91 181 450 1234. Email: bookings@swantravels.in

Services: holiday packages, honeymoon and family trips, group tours, flight and hotel booking,
airport transfers and cabs, visa assistance, travel insurance, forex.

Booking terms: 25% advance to confirm a booking, balance 15 days before travel.
Payment by UPI, bank transfer, credit or debit card. EMI available on cards above Rs 25,000.

Cancellation: free until 15 days before departure; 25% charge 8 to 14 days before;
50% charge 3 to 7 days before; no refund within 48 hours of departure. Flight and visa fees are non-refundable.

Visa: we handle documentation for Dubai, Thailand, Singapore and Schengen.
Visa fees are charged at actuals and are not part of package prices.`;

const PACKAGES = [
  { Package: 'Goa Beach Escape', Destination: 'Goa', Duration: '4 days 3 nights', Price: 'Rs 12,999 per person', Hotel: 'Calangute 3-star, breakfast included', Transport: 'Airport transfers, no flights', Includes: 'Hotel, breakfast, transfers, North Goa sightseeing', BestSeason: 'October to March' },
  { Package: 'Manali Hills', Destination: 'Manali', Duration: '5 days 4 nights', Price: 'Rs 14,499 per person', Hotel: 'Mall Road 3-star, breakfast and dinner', Transport: 'Volvo bus from Delhi, local cab', Includes: 'Hotel, meals, Solang Valley, Rohtang permit assistance', BestSeason: 'March to June, September to November' },
  { Package: 'Shimla Kufri Family', Destination: 'Shimla', Duration: '4 days 3 nights', Price: 'Rs 11,999 per person', Hotel: 'Shimla 3-star, breakfast and dinner', Transport: 'Private cab from Chandigarh', Includes: 'Hotel, meals, Kufri, Mall Road, Jakhoo temple', BestSeason: 'All year' },
  { Package: 'Kashmir Paradise', Destination: 'Kashmir', Duration: '6 days 5 nights', Price: 'Rs 21,999 per person', Hotel: 'Srinagar hotel plus Dal Lake houseboat', Transport: 'Flights extra, all local transfers included', Includes: 'Hotel, houseboat, all meals, Gulmarg, Pahalgam, Shikara ride', BestSeason: 'April to October' },
  { Package: 'Kerala Backwaters', Destination: 'Kerala', Duration: '6 days 5 nights', Price: 'Rs 19,499 per person', Hotel: 'Munnar and Alleppey hotels plus houseboat', Transport: 'Private cab, flights extra', Includes: 'Hotel, houseboat, all meals, tea garden tour, Kathakali show', BestSeason: 'September to March' },
  { Package: 'Rajasthan Royal', Destination: 'Rajasthan', Duration: '7 days 6 nights', Price: 'Rs 23,999 per person', Hotel: 'Heritage hotels in Jaipur, Jodhpur, Udaipur', Transport: 'Private cab throughout', Includes: 'Hotels, breakfast, forts and palaces, Amer Fort, lake boat ride', BestSeason: 'October to March' },
  { Package: 'Andaman Islands', Destination: 'Andaman', Duration: '6 days 5 nights', Price: 'Rs 28,999 per person', Hotel: 'Port Blair and Havelock resorts', Transport: 'Flights extra, ferries included', Includes: 'Resorts, breakfast, Radhanagar beach, Cellular Jail, snorkelling', BestSeason: 'October to May' },
  { Package: 'Dubai Dazzle', Destination: 'Dubai', Duration: '5 days 4 nights', Price: 'Rs 46,999 per person', Hotel: 'Deira 4-star, breakfast included', Transport: 'Return flights from Delhi included', Includes: 'Flights, hotel, breakfast, desert safari, Dhow cruise, city tour. Visa fee extra', BestSeason: 'November to March' },
  { Package: 'Thailand Explorer', Destination: 'Thailand', Duration: '6 days 5 nights', Price: 'Rs 39,999 per person', Hotel: 'Bangkok and Pattaya 4-star', Transport: 'Return flights from Delhi included', Includes: 'Flights, hotels, breakfast, Coral Island, Safari World. Visa on arrival fee extra', BestSeason: 'November to April' },
  { Package: 'Singapore Family Fun', Destination: 'Singapore', Duration: '5 days 4 nights', Price: 'Rs 54,999 per person', Hotel: 'Clarke Quay 4-star, breakfast included', Transport: 'Return flights from Delhi included', Includes: 'Flights, hotel, breakfast, Universal Studios, Sentosa, Gardens by the Bay. Visa extra', BestSeason: 'All year' },
  { Package: 'Bali Honeymoon', Destination: 'Bali', Duration: '6 days 5 nights', Price: 'Rs 52,999 per person', Hotel: 'Kuta and Ubud 4-star with private pool villa night', Transport: 'Return flights from Delhi included', Includes: 'Flights, hotels, breakfast, Nusa Penida day trip, candle light dinner', BestSeason: 'April to October' },
  { Package: 'Maldives Luxury', Destination: 'Maldives', Duration: '5 days 4 nights', Price: 'Rs 89,999 per person', Hotel: 'Water villa, all meals included', Transport: 'Return flights plus speedboat transfer', Includes: 'Flights, water villa, all meals, snorkelling, sunset cruise', BestSeason: 'November to April' },
];

const CABS = [
  { Service: 'Airport transfer', Route: 'Jalandhar to Delhi Airport', Vehicle: 'Sedan (Dzire)', Price: 'Rs 5,500 one way', Capacity: '4 passengers' },
  { Service: 'Airport transfer', Route: 'Jalandhar to Delhi Airport', Vehicle: 'SUV (Innova)', Price: 'Rs 7,800 one way', Capacity: '6 passengers' },
  { Service: 'Airport transfer', Route: 'Jalandhar to Amritsar Airport', Vehicle: 'Sedan (Dzire)', Price: 'Rs 2,400 one way', Capacity: '4 passengers' },
  { Service: 'Local sightseeing', Route: 'Jalandhar city, 8 hours', Vehicle: 'Sedan (Dzire)', Price: 'Rs 2,200 per day', Capacity: '4 passengers' },
  { Service: 'Outstation', Route: 'Jalandhar to Shimla', Vehicle: 'SUV (Innova)', Price: 'Rs 9,500 one way', Capacity: '6 passengers' },
  { Service: 'Outstation', Route: 'Jalandhar to Manali', Vehicle: 'SUV (Innova)', Price: 'Rs 11,000 one way', Capacity: '6 passengers' },
];

function seedDemo() {
  if (store.tenants.bySlug(DEMO.slug) || store.users.byEmail(DEMO.email)) return null;

  const tenant = store.tenants.create({ slug: DEMO.slug, name: DEMO.company });
  store.users.create({
    tenantId: tenant.id,
    email: DEMO.email,
    passwordHash: bcrypt.hashSync(DEMO.password, 10),
    name: DEMO.ownerName,
    role: 'owner',
  });
  const agent = store.agents.create({
    tenantId: tenant.id,
    companyName: DEMO.company,
    name: DEMO.agentName,
    greeting: GREETING,
  });
  store.agents.update(agent.id, tenant.id, {
    instructions: INSTRUCTIONS,
    knowledge: KNOWLEDGE,
    business_hours: 'Monday to Saturday, 10am to 7pm IST. Closed Sunday.',
    escalation_number: '',
    language_mode: 'auto',
  });
  store.sources.create({
    tenantId: tenant.id,
    kind: 'excel',
    name: 'Holiday packages (sample)',
    config: { sheet: 'Packages' },
    rows: PACKAGES,
  });
  store.sources.create({
    tenantId: tenant.id,
    kind: 'excel',
    name: 'Cabs and transfers (sample)',
    config: { sheet: 'Cabs' },
    rows: CABS,
  });

  logger.info('demo workspace created', { email: DEMO.email, password: DEMO.password });
  return tenant;
}

module.exports = { seedDemo, DEMO };

if (require.main === module) {
  const created = seedDemo();
  console.log(
    created
      ? `Demo workspace ready.\n  Email:    ${DEMO.email}\n  Password: ${DEMO.password}`
      : 'Demo workspace already exists.'
  );
}
