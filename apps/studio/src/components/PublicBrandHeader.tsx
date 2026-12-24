import { brandInitial, safeLogoUrl, type PublicBrand } from '../lib/wave5b-forms';

export function PublicBrandHeader({ brand }: { brand?: PublicBrand }) {
  if (!brand) return null;
  const name = brand.name?.trim();
  const logoUrl = safeLogoUrl(brand.logoUrl);
  if (!name && !logoUrl) return null;
  return (
    <div className="w5b-brand">
      {logoUrl ? (
        <img className="w5b-brand-logo" src={logoUrl} alt={name ? '' : 'Shop logo'} referrerPolicy="no-referrer" />
      ) : (
        name && (
          <span className="w5b-brand-mark" aria-hidden="true">
            {brandInitial(name)}
          </span>
        )
      )}
      {name && <span className="w5b-brand-name">{name}</span>}
    </div>
  );
}
