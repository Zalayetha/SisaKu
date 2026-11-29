# Emission Factors Methodology (CO₂e Estimate)

SisaKu reports greenhouse gas impact from food waste as a **CO₂e estimate** in kilograms of carbon dioxide equivalent (`kg CO₂e`). Numbers are directional estimates for kitchen decision-making, not certified carbon accounting and not Indonesia-specific life-cycle assessments.

## CO₂e Estimate Formula and Boundaries

For every kilogram of logged food waste, SisaKu computes a CO₂e estimate as:

`CO₂e estimate (kg) = waste_kg × (production_kg_co2e_per_kg + landfill_kg_co2e_per_kg)`

- **Production factor**: Upstream farm-to-retail emissions per kg of raw product from Our World in Data `ghg-per-kg-poore` (Poore & Nemecek 2018, data year 2010).
- **Landfill factor**: Downstream methane emissions from food waste decomposing in landfill, computed from IPCC 2006 / 2019 Refinement parameters (`1.134 kg CO₂e/kg` for every food category).
- **No cooked-weight correction**: Production factors are per raw kilogram, whereas kitchen waste is often weighed cooked. Starchy foods that absorb water during cooking (such as cooked rice) therefore read slightly high.
- **Uncovered categories**: If a menu item's `food_category` has no row in `emission_factors`, SisaKu reports its weight as uncovered in kilograms rather than guessing a CO₂e estimate.
- **Worked example**: `0.36 kg` Rendang Sapi (`beef`, `100.614 kg CO₂e/kg`) plus `1.0 kg` Nasi Putih (`rice`, `5.584 kg CO₂e/kg`) yields an estimated `41.81 kg CO₂e`.

## IPCC Landfill Methane Factor (1.134 kg CO₂e/kg)

Every food category uses the same landfill disposal factor of **`1.134 kg CO₂e per kg`** of food waste, counted once as the total lifetime methane the waste will eventually emit:

`0.15 (DOC) × 0.7 (DOCf) × 0.6 (MCF) × 0.5 (F) × (16 / 12) × (1 − 0) = 0.042 kg CH₄`
`0.042 kg CH₄ × 27.0 (GWP₁₀₀) = 1.134 kg CO₂e/kg`

- **DOC = 0.15** (degradable organic carbon for food waste): IPCC 2006 Guidelines, Vol 5, Ch 2, Table 2.4.
- **DOCf = 0.7** (fraction of DOC that decomposes under anaerobic conditions for food waste): IPCC 2019 Refinement, Vol 5, Ch 3, Table 3.0.
- **MCF = 0.6** (methane correction factor for uncategorised solid waste disposal sites): IPCC 2019 Refinement, Vol 5, Ch 3, Table 3.1. SisaKu uses `0.6` rather than `1.0` because most Indonesian municipal waste goes to unmanaged or semi-controlled dumps rather than managed anaerobic landfills.
- **F = 0.5** (fraction of CH₄ in generated landfill gas) and **OX = 0** (oxidation factor): IPCC 2019 Refinement, Vol 5, Ch 3, Table 3.2 and Equations 3.1–3.6.
- **16/12**: Molecular weight ratio of methane (CH₄) to carbon (C).
- **GWP₁₀₀ = 27.0** (100-year global warming potential for non-fossil methane): IPCC AR6 WG1, Table 7.15.

## Rice (`rice`) — 4.45 kg CO₂e/kg Production

- **Food category**: `rice` (e.g., Nasi Putih).
- **Our World in Data / Poore & Nemecek 2018 product**: `Rice` (per kg raw product, data year 2010).
- **Production factor**: `4.45 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `5.584 kg CO₂e/kg`.
- **Note**: Because cooked rice absorbs water and SisaKu applies no cooked-weight correction, CO₂e estimates for cooked rice waste are conservative (biased upward).

## Beef (`beef`) — 99.48 kg CO₂e/kg Production

- **Food category**: `beef` (e.g., Rendang Sapi).
- **Our World in Data / Poore & Nemecek 2018 product**: `Beef (beef herd)` (per kg raw product, data year 2010).
- **Production factor**: `99.48 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `100.614 kg CO₂e/kg`.
- **Note**: Beef has by far the highest upstream emission intensity of the eight seeded categories; even small portion reductions in beef waste yield large CO₂e estimate savings.

## Chicken (`chicken`) — 9.87 kg CO₂e/kg Production

- **Food category**: `chicken` (e.g., Ayam Goreng).
- **Our World in Data / Poore & Nemecek 2018 product**: `Poultry Meat` (per kg raw product, data year 2010).
- **Production factor**: `9.87 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `11.004 kg CO₂e/kg`.

## Fish (`fish`) — 13.63 kg CO₂e/kg Production

- **Food category**: `fish` (e.g., Ikan Bakar).
- **Our World in Data / Poore & Nemecek 2018 product**: `Fish (farmed)` (per kg raw product, data year 2010).
- **Production factor**: `13.63 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `14.764 kg CO₂e/kg`.

## Eggs (`eggs`) — 4.67 kg CO₂e/kg Production

- **Food category**: `eggs` (e.g., Telur Balado).
- **Our World in Data / Poore & Nemecek 2018 product**: `Eggs` (per kg raw product, data year 2010).
- **Production factor**: `4.67 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `5.804 kg CO₂e/kg`.

## Soy (`soy`) — 3.16 kg CO₂e/kg Production

- **Food category**: `soy` (e.g., Tempe Orek).
- **Our World in Data / Poore & Nemecek 2018 product**: `Tofu` (per kg raw product, data year 2010).
- **Production factor**: `3.16 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `4.294 kg CO₂e/kg`.

## Vegetables (`vegetables`) — 0.53 kg CO₂e/kg Production

- **Food category**: `vegetables` (e.g., Sayur Lodeh, Gado-gado).
- **Our World in Data / Poore & Nemecek 2018 product**: `Other Vegetables` (per kg raw product, data year 2010).
- **Production factor**: `0.53 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `1.664 kg CO₂e/kg`.
- **Note**: For vegetables, landfill methane (`1.134 kg CO₂e/kg`) accounts for more than two-thirds of the total CO₂e estimate, making landfill diversion especially impactful.

## Fruit (`fruit`) — 1.05 kg CO₂e/kg Production

- **Food category**: `fruit` (e.g., Es Campur, Kolak Pisang).
- **Our World in Data / Poore & Nemecek 2018 product**: `Other Fruit` (per kg raw product, data year 2010).
- **Production factor**: `1.05 kg CO₂e/kg`.
- **Landfill factor**: `1.134 kg CO₂e/kg`.
- **Combined CO₂e estimate factor**: `2.184 kg CO₂e/kg`.
