import { forwardRef } from "react";
import { useNavigate } from "react-router-dom";
import dooriumLogo from "@/assets/doorium-logo-new.png";

const navLinks = [
  { label: "Услуги", href: "/services" },
  { label: "Портфолио", href: "/portfolio" },
  { label: "Контакты", href: "/contacts" },
  { label: "Вакансии", href: "/careers" },
  { label: "Стать Партнёром", href: "/partner" },
];

const Footer = forwardRef<HTMLElement>((_, ref) => {
  const navigate = useNavigate();

  return (
    <footer
      ref={ref}
      className="relative pt-16 md:pt-20 pb-6 px-8 md:px-16 lg:px-24"
      style={{
        background: "hsl(50 14% 5%)",
        borderTop: "1px solid hsl(34 24% 48% / 0.12)",
      }}
    >
      <div className="max-w-6xl mx-auto">
        {/* Top row */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6 mb-6">
          <button
            onClick={() => {
              navigate("/");
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            className="bg-transparent border-none cursor-pointer p-0"
          >
            <img
              src={dooriumLogo}
              alt="Doorium Service"
              className="h-[6rem] md:h-[10rem] w-auto brightness-0 invert opacity-70 -my-6 md:-my-12"
            />
          </button>

          <nav className="flex flex-wrap gap-4 md:gap-6">
            {navLinks.map((link) => (
              <button
                key={link.href}
                onClick={() => {
                  navigate(link.href);
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
                className="font-body text-xs tracking-[0.15em] uppercase text-doorium-platinum/40 hover:text-primary transition-colors duration-300 bg-transparent border-none cursor-pointer p-0"
              >
                {link.label}
              </button>
            ))}
          </nav>
        </div>

        <div className="h-px bg-doorium-platinum/10 mb-4" />

        {/* Contact info */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 mb-4">
          <div className="flex flex-col sm:flex-row gap-2 sm:gap-6">
            <div>
              <p className="font-body text-[10px] tracking-wider text-doorium-platinum/30 mb-0.5">Москва</p>
              <a href="tel:+79168191996" className="font-body text-lg font-bold tracking-wide text-doorium-platinum/80 hover:text-primary transition-colors" style={{ fontVariantNumeric: 'lining-nums tabular-nums' }}>
                +7 (916) 819-19-96
              </a>
            </div>
            <div>
              <p className="font-body text-[10px] tracking-wider text-doorium-platinum/30 mb-0.5">Санкт-Петербург</p>
              <a href="tel:+79268637008" className="font-body text-lg font-bold tracking-wide text-doorium-platinum/80 hover:text-primary transition-colors" style={{ fontVariantNumeric: 'lining-nums tabular-nums' }}>
                +7 (926) 863-70-08
              </a>
            </div>
          </div>
          <div className="flex items-center gap-4">
            <a href="mailto:info@doorium.ru" className="font-body text-xs tracking-wider text-doorium-platinum/40 hover:text-primary transition-colors">
              info@doorium.ru
            </a>
            {/* Social */}
            <div className="flex gap-2">
              <a
                href="https://max.ru/u/f9LHodD0cOJMEjKWRIkz2LvqUetirYd-JBWylARJJOTxfauqq9Q_PPRR9-4"
                target="_blank"
                rel="noopener noreferrer"
                className="w-7 h-7 rounded-full bg-doorium-platinum/10 flex items-center justify-center text-doorium-platinum/30 hover:text-primary hover:bg-primary/10 transition-colors text-[10px] font-bold"
                aria-label="Max"
              >
                M
              </a>
            </div>
          </div>
        </div>

        <div className="h-px bg-doorium-platinum/10 mb-4" />

        <p className="font-body text-[10px] tracking-wider text-doorium-platinum/25 text-center sm:text-left">
          © {new Date().getFullYear()} DOORIUM SERVICE. ВСЕ ПРАВА ЗАЩИЩЕНЫ.
        </p>
      </div>
    </footer>
  );
});

Footer.displayName = "Footer";

export default Footer;
