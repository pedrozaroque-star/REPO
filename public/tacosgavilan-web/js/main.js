/**
 * @module TacosGavilan/Main
 * @description Official client-side animation engine, bilingual translation controller (EN/ES),
 * interactive Google Maps store locator with controlled retry and accessible fallback card,
 * accessible dialog overlays (WCAG 2.2 AA compliant focus traps), and live serverless contact pipeline.
 *
 * @businessRules
 *   1. DoorDash Storefront (order.online synced to Toast POS) is the exclusive transactional ordering
 *      destination for Tacos Gavilan. Progressive-enhancement corporate CTAs open our branded 15-store
 *      Order Online selector modal (Pickup/Delivery toggle, GPS nearest sort, live America/Los_Angeles
 *      hours, canonical customer-facing LA cross-street names) linking via target="_blank" rel="noopener noreferrer"
 *      with ?hideModal=true&pickup=true or &delivery=true.
 *   2. Exactly 15 active Southern California locations (including Norwalk 1327857, Slauson 23989119,
 *      Los Angeles Vernon & Broadway 260769, Los Angeles Central & Washington 260847, West Covina 725035).
 *   3. Strict brand name: strictly "Tacos Gavilan" (zero "El Gavilan", zero emojis).
 *   4. Full bilingual support (EN/ES) persisted via safeStorage['tacosgavilan_lang'].
 *   5. Contact form routes asynchronously to Vercel Serverless /api/contact, guarded with
 *      in-memory rate limiting and honeypot bot trap, persisting to Supabase public.customer_feedback.
 *   6. Pre-processed WebP assets; zero runtime canvas pixel scanning on main thread.
 *
 * @dataFlow
 *   - data/stores.json -> static HTML cards in index.html & gavilanLocations markers.
 *   - GET /api/store-ranking -> Supabase public.sales_daily_cache -> live monthly Net Sales ranking
 *     (descending) applied automatically to #locations-grid, #locations-list, store <select> dropdowns,
 *     and gavilanLocations.
 *   - #contact-form -> POST /api/contact -> Supabase public.customer_feedback.
 *   - Google Maps API -> Interactive locator with dark/light/satellite themes, first-party `/api/geo` IP fallback, and 15-store fallback card.
 *
 * @notes
 *   - Slauson / LA Broadway store ID collision resolved (Slauson assigned 23989119).
 *   - Automatic monthly store ordering (initLiveStoreRanking) syncs store card positions with the
 *     VENTAS monitoring module (6:00 AM America/Los_Angeles business day boundary).
 *   - Hardened in 2026-11 security pass: replaced third-party `geojs.io`/`ipapi.co` with first-party `/api/geo`,
 *     and guarded `legalDialogTriggers` and `storeCatalogBySlug` lookups with `Object.prototype.hasOwnProperty.call`.
 *   - Fixed translation text node replacement to prevent destroying child SVGs.
 *   - Enhanced keyboard accessibility (WCAG 2.2 AA) with roving tabindex and focus traps.
 *   - Protected storage access with safeStorage helper against Private Browsing exceptions.
 *   - Privacy modal uses one trigger path so focus returns to the original contact link.
 *   - Google Maps loads only after the visitor opens the locator and falls back if tiles never load.
 *   - Location-page legal links can deep-link to the matching accessible homepage dialog.
 */

document.addEventListener('DOMContentLoaded', () => {

    /* ==========================================================
       0. SHARED STATE, SAFE STORAGE & FOCUS MANAGEMENT
       ========================================================== */
    const safeStorage = {
        getItem: (key) => {
            try { return localStorage.getItem(key); } catch (e) { return null; }
        },
        setItem: (key, val) => {
            try { localStorage.setItem(key, val); } catch (e) {}
        },
        removeItem: (key) => {
            try { localStorage.removeItem(key); } catch (e) {}
        }
    };

    const savedLang = safeStorage.getItem('tacosgavilan_lang');
    let currentLang = (savedLang === 'es' || savedLang === 'en') ? savedLang : 'en';
    let syncOrderExperienceUI = null;
    const isDesktop = window.matchMedia('(pointer: fine)').matches;

    // Focus trap manager for WCAG 2.2 AA modal and drawer compliance
    let trapKeyHandler = null;
    let previousActiveElement = null;

    const trapFocus = (container) => {
        if (!container) return;
        previousActiveElement = document.activeElement;

        const focusables = Array.from(container.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )).filter(el => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement);

        const firstEl = focusables[0];
        const lastEl = focusables[focusables.length - 1];

        // Isolate background landmarks from screen readers and keyboard navigation
        const landmarks = ['#header', '#main-content', '#footer'];
        landmarks.forEach(sel => {
            const el = document.querySelector(sel);
            if (el && !container.contains(el) && !el.contains(container)) {
                el.setAttribute('inert', '');
            }
        });

        if (trapKeyHandler) document.removeEventListener('keydown', trapKeyHandler);

        trapKeyHandler = (e) => {
            if (e.key !== 'Tab') return;
            if (e.shiftKey) {
                if (document.activeElement === firstEl) {
                    e.preventDefault();
                    if (lastEl) lastEl.focus();
                }
            } else {
                if (document.activeElement === lastEl) {
                    e.preventDefault();
                    if (firstEl) firstEl.focus();
                }
            }
        };

        document.addEventListener('keydown', trapKeyHandler);
        if (firstEl) firstEl.focus();
    };

    const releaseFocus = (returnFocus = true) => {
        if (trapKeyHandler) {
            document.removeEventListener('keydown', trapKeyHandler);
            trapKeyHandler = null;
        }

        const landmarks = ['#header', '#main-content', '#footer'];
        landmarks.forEach(sel => {
            const el = document.querySelector(sel);
            if (el) el.removeAttribute('inert');
        });

        if (returnFocus && previousActiveElement && typeof previousActiveElement.focus === 'function') {
            try {
                previousActiveElement.focus({ preventScroll: true });
            } catch (_) {
                previousActiveElement.focus();
            }
        }
        previousActiveElement = null;
    };

    /* ==========================================================
       1. FOOTER DYNAMIC COPYRIGHT YEAR
       ========================================================== */
    const yearEl = document.getElementById('year');
    if (yearEl) yearEl.textContent = new Date().getFullYear();

    /* ==========================================================
       2. SCROLL PROGRESS BAR
       ========================================================== */
    const scrollProgressEl = document.getElementById('scroll-progress');
    let scrollTicking = false;

    const updateScrollProgress = () => {
        if (!scrollProgressEl) return;
        const docHeight = document.documentElement.scrollHeight;
        const winHeight = window.innerHeight;
        const scrollable = docHeight - winHeight;
        if (scrollable <= 0) {
            scrollProgressEl.style.width = '0%';
            return;
        }
        const pct = (window.scrollY / scrollable) * 100;
        scrollProgressEl.style.width = `${Math.min(pct, 100)}%`;
    };

    if (scrollProgressEl) {
        window.addEventListener('scroll', () => {
            if (!scrollTicking) {
                requestAnimationFrame(() => {
                    updateScrollProgress();
                    scrollTicking = false;
                });
                scrollTicking = true;
            }
        }, { passive: true });
        updateScrollProgress();
    }

    /* ==========================================================
       3. HEADER SCROLL FROSTED GLASS EFFECT
       ========================================================== */
    const header = document.getElementById('header');

    const handleHeaderScroll = () => {
        if (!header) return;
        if (window.scrollY > 40) {
            header.classList.add('scrolled');
        } else {
            header.classList.remove('scrolled');
        }
    };

    window.addEventListener('scroll', handleHeaderScroll, { passive: true });
    handleHeaderScroll();

    /* ==========================================================
       4. MOBILE MENU & ACCESSIBLE DRAWER CONTROLLER
       ========================================================== */
    const mobileToggle = document.getElementById('mobile-menu-toggle');
    const nav = document.getElementById('mobile-navigation') || document.getElementById('nav');
    const navDrawerClose = document.getElementById('nav-drawer-close');

    const syncNavAccessibility = () => {
        if (!nav) return;
        const isOpen = nav.classList.contains('is-open') || nav.classList.contains('nav-open');
        if (window.innerWidth > 768) {
            nav.removeAttribute('aria-hidden');
        } else {
            nav.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
        }
    };

    const openMenu = () => {
        if (!mobileToggle || !nav) return;
        nav.classList.add('is-open', 'nav-open', 'mobile-menu-open');
        mobileToggle.classList.add('active', 'is-open');
        mobileToggle.setAttribute('aria-expanded', 'true');
        mobileToggle.setAttribute('aria-label', currentLang === 'es' ? 'Cerrar menú de navegación' : 'Close navigation menu');
        nav.setAttribute('aria-hidden', 'false');
        document.body.classList.add('mobile-menu-open', 'menu-open');

        const firstFocusable = nav.querySelector('a, button');
        if (firstFocusable) {
            setTimeout(() => firstFocusable.focus(), 60);
        }
        trapFocus(nav);
    };

    const closeMenu = (returnFocus = true) => {
        if (!nav) return;
        if (!nav.classList.contains('is-open') && !nav.classList.contains('nav-open')) return;
        nav.classList.remove('is-open', 'nav-open', 'mobile-menu-open');
        if (mobileToggle) {
            mobileToggle.classList.remove('active', 'is-open');
            mobileToggle.setAttribute('aria-expanded', 'false');
            mobileToggle.setAttribute('aria-label', currentLang === 'es' ? 'Abrir menú de navegación' : 'Open navigation menu');
        }
        syncNavAccessibility();
        document.body.classList.remove('mobile-menu-open', 'menu-open');
        releaseFocus(returnFocus);

        if (returnFocus && mobileToggle && window.innerWidth <= 768) {
            try {
                mobileToggle.focus({ preventScroll: true });
            } catch (_) {
                mobileToggle.focus();
            }
        }
    };

    // Expose closeMenu for modals and external triggers
    window._closeGavilanMobileMenu = closeMenu;

    if (mobileToggle && nav) {
        syncNavAccessibility();

        mobileToggle.addEventListener('click', (e) => {
            e.stopPropagation();
            if (nav.classList.contains('is-open') || nav.classList.contains('nav-open')) {
                closeMenu(true);
            } else {
                openMenu();
            }
        });

        if (navDrawerClose) {
            navDrawerClose.addEventListener('click', () => closeMenu(true));
        }

        // Close on internal link click without fighting navigation focus
        nav.querySelectorAll('.nav-link, a').forEach(link => {
            link.addEventListener('click', () => {
                closeMenu(false);
            });
        });

        // Close on outside click (excluding lang-toggle so users can toggle language inside drawer)
        document.addEventListener('click', (e) => {
            if ((nav.classList.contains('is-open') || nav.classList.contains('nav-open')) &&
                !nav.contains(e.target) &&
                !mobileToggle.contains(e.target) &&
                !e.target.closest('#lang-toggle')) {
                closeMenu(true);
            }
        });

        // Close on Escape key
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && (nav.classList.contains('is-open') || nav.classList.contains('nav-open'))) {
                closeMenu();
            }
        });

        // Close on resize to desktop (> 768px) and keep aria-hidden synced
        window.addEventListener('resize', () => {
            if (window.innerWidth > 768 && (nav.classList.contains('is-open') || nav.classList.contains('nav-open'))) {
                closeMenu(false);
            }
            syncNavAccessibility();
        });
    }

    /* ==========================================================
       5. SMOOTH ANCHOR SCROLLING (OFFSET FOR FIXED HEADER)
       ========================================================== */
    document.querySelectorAll('a[href^="#"]').forEach(anchor => {
        anchor.addEventListener('click', function(e) {
            const targetId = this.getAttribute('href');
            if (targetId === '#' || !targetId.startsWith('#')) return;

            const targetElement = document.querySelector(targetId);
            if (targetElement) {
                e.preventDefault();
                const headerHeight = header ? header.offsetHeight : 70;
                const elementPosition = targetElement.getBoundingClientRect().top;
                const offsetPosition = Math.max(0, elementPosition + window.scrollY - headerHeight);

                window.scrollTo({
                    top: offsetPosition,
                    behavior: 'smooth'
                });

                // Accessible focus
                targetElement.setAttribute('tabindex', '-1');
                targetElement.focus({ preventScroll: true });
            }
        });
    });

    /* ==========================================================
       6. SCROLL REVEAL ANIMATIONS (INTERSECTION OBSERVER)
       ========================================================== */
    const animSelector = '.animate-up, .fade-in-up, .fade-in-left, .fade-in-right, .fade-in, .text-reveal';
    const animElements = document.querySelectorAll(animSelector);

    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (!prefersReducedMotion && 'IntersectionObserver' in window && animElements.length > 0) {
        try {
            document.documentElement.classList.add('js-animations-enabled');

            const revealElement = (el) => {
                el.classList.add('is-visible');
                el.classList.add('is-revealed');
            };

            const revealObserver = new IntersectionObserver((entries, observer) => {
                entries.forEach(entry => {
                    if (entry.isIntersecting || entry.boundingClientRect.top < window.innerHeight) {
                        revealElement(entry.target);
                        observer.unobserve(entry.target);
                    }
                });
            }, {
                root: null,
                rootMargin: '0px 0px 80px 0px',
                threshold: 0.01
            });

            animElements.forEach(el => {
                const rect = el.getBoundingClientRect();
                const isHero = el.closest('.hero, #home, #hero') !== null;
                const isInInitialViewport = rect.top < (window.innerHeight || document.documentElement.clientHeight);

                if (isHero || isInInitialViewport) {
                    revealElement(el);
                } else {
                    revealObserver.observe(el);
                }
            });

            const safetyCheck = () => {
                const vh = window.innerHeight || document.documentElement.clientHeight;
                animElements.forEach(el => {
                    if (!el.classList.contains('is-visible')) {
                        const r = el.getBoundingClientRect();
                        if (r.top < vh + 100) {
                            revealElement(el);
                            revealObserver.unobserve(el);
                        }
                    }
                });
            };

            window.addEventListener('load', safetyCheck, { once: true });
            setTimeout(safetyCheck, 500);

        } catch (err) {
            console.warn('Scroll reveal observer error, revealing all elements:', err);
            animElements.forEach(el => {
                el.classList.add('is-visible');
                el.classList.add('is-revealed');
            });
            document.documentElement.classList.remove('js-animations-enabled');
        }
    } else {
        animElements.forEach(el => {
            el.classList.add('is-visible');
            el.classList.add('is-revealed');
        });
    }

    /* ==========================================================
       7. MENU CATEGORY TABS & ARIA TABLIST FILTERING
       Smooth Cross-Fade Transition, Roving Tabindex & Rapid Clicks Safe
       ========================================================== */
    const menuTabs = Array.from(document.querySelectorAll('.menu-tab'));
    const menuItems = Array.from(document.querySelectorAll('.menu-item'));
    const menuGrid = document.getElementById('menu-grid');
    let isMenuTransitioning = false;
    let menuFadeOutTimer = null;
    let menuReleaseTimer = null;

    function filterMenuCategory(category, isImmediate = false) {
        if (!menuGrid || menuItems.length === 0) return;

        // Cancel any pending transition timers from rapid clicks
        if (menuFadeOutTimer) {
            clearTimeout(menuFadeOutTimer);
            menuFadeOutTimer = null;
        }
        if (menuReleaseTimer) {
            clearTimeout(menuReleaseTimer);
            menuReleaseTimer = null;
        }

        // Update active tab & ARIA attributes with roving tabindex
        menuTabs.forEach(t => {
            const isSelected = t.getAttribute('data-category') === category;
            t.classList.toggle('active', isSelected);
            t.setAttribute('aria-selected', isSelected ? 'true' : 'false');
            t.setAttribute('tabindex', isSelected ? '0' : '-1');
            if (isSelected && t.id) {
                menuGrid.setAttribute('aria-labelledby', t.id);
            }
        });

        if (isImmediate) {
            menuItems.forEach(item => {
                const itemCat = item.getAttribute('data-category');
                if (category === 'all' || itemCat === category) {
                    item.style.display = '';
                    item.style.opacity = '1';
                    item.style.transform = 'translateY(0) scale(1)';
                    item.classList.remove('category-hidden');
                    item.classList.add('category-visible');
                } else {
                    item.style.display = 'none';
                    item.style.opacity = '0';
                    item.classList.add('category-hidden');
                    item.classList.remove('category-visible');
                }
            });
            isMenuTransitioning = false;
            return;
        }

        // Lock container height to prevent jarring layout jump during fade-out
        const currentHeight = menuGrid.offsetHeight;
        menuGrid.style.minHeight = `${currentHeight}px`;

        // Phase 1: Smoothly fade out currently visible items
        const visibleItems = menuItems.filter(item => item.style.display !== 'none');
        visibleItems.forEach(item => {
            item.style.transition = 'opacity 0.15s ease, transform 0.15s ease';
            item.style.opacity = '0';
            item.style.transform = 'translateY(8px) scale(0.98)';
        });

        // Phase 2: Switch visibility and stagger fade-in matching items
        menuFadeOutTimer = setTimeout(() => {
            const incomingItems = [];

            menuItems.forEach(item => {
                const itemCat = item.getAttribute('data-category');
                if (category === 'all' || itemCat === category) {
                    item.style.display = '';
                    item.style.opacity = '0';
                    item.style.transform = 'translateY(12px) scale(0.97)';
                    item.classList.remove('category-hidden');
                    item.classList.add('category-visible');
                    incomingItems.push(item);
                } else {
                    item.style.display = 'none';
                    item.style.opacity = '0';
                    item.classList.add('category-hidden');
                    item.classList.remove('category-visible');
                }
            });

            requestAnimationFrame(() => {
                incomingItems.forEach((item, index) => {
                    setTimeout(() => {
                        item.style.transition = 'opacity 0.28s cubic-bezier(0.16, 1, 0.3, 1), transform 0.28s cubic-bezier(0.16, 1, 0.3, 1)';
                        item.style.opacity = '1';
                        item.style.transform = 'translateY(0) scale(1)';
                    }, index * 25);
                });

                menuReleaseTimer = setTimeout(() => {
                    menuGrid.style.transition = 'min-height 0.3s ease';
                    menuGrid.style.minHeight = '';
                    isMenuTransitioning = false;
                }, Math.max(250, incomingItems.length * 25 + 150));
            });
        }, 140);
    }

    if (menuTabs.length > 0 && menuItems.length > 0) {
        menuTabs.forEach((tab, idx) => {
            tab.addEventListener('click', () => {
                tab.focus();
                if (tab.classList.contains('active')) return;
                const category = tab.getAttribute('data-category');
                filterMenuCategory(category, false);
            });

            // Arrow key navigation (roving tabindex)
            tab.addEventListener('keydown', (e) => {
                let targetIdx = null;
                if (e.key === 'ArrowRight') {
                    targetIdx = (idx + 1) % menuTabs.length;
                } else if (e.key === 'ArrowLeft') {
                    targetIdx = (idx - 1 + menuTabs.length) % menuTabs.length;
                } else if (e.key === 'Home') {
                    targetIdx = 0;
                } else if (e.key === 'End') {
                    targetIdx = menuTabs.length - 1;
                }

                if (targetIdx !== null) {
                    e.preventDefault();
                    const targetTab = menuTabs[targetIdx];
                    targetTab.click();
                    targetTab.focus();
                }
            });
        });

        // Pre-select and filter 'tacos' by default on page load!
        filterMenuCategory('tacos', true);
    }

    /* ==========================================================
       8. ANIMATED STATS COUNTERS (EASE-OUT CUBIC)
       ========================================================== */
    const counters = document.querySelectorAll('.counter');

    if (counters.length > 0 && 'IntersectionObserver' in window) {
        const animateCounter = (el) => {
            const target = parseInt(el.getAttribute('data-target'), 10);
            if (isNaN(target)) return;

            const duration = 1800;
            const startVal = target === 1992 ? 1980 : 0;
            let startTime = null;

            const step = (timestamp) => {
                if (!startTime) startTime = timestamp;
                const elapsed = timestamp - startTime;
                const progress = Math.min(elapsed / duration, 1);
                const eased = 1 - Math.pow(1 - progress, 3);
                const currentValue = Math.round(startVal + eased * (target - startVal));

                el.textContent = currentValue;

                if (progress < 1) {
                    requestAnimationFrame(step);
                } else {
                    el.textContent = target;
                }
            };

            requestAnimationFrame(step);
        };

        const counterObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    animateCounter(entry.target);
                    counterObserver.unobserve(entry.target);
                }
            });
        }, { threshold: 0.3 });

        counters.forEach(counter => counterObserver.observe(counter));
    }

    /* ==========================================================
       9. HERO BACKGROUND (NO ZOOM CROP)
       ========================================================== */
    const heroBgImg = document.querySelector('.hero-bg img');
    if (heroBgImg) {
        heroBgImg.style.transform = 'none';
    }

    /* ==========================================================
       10. ASYNCHRONOUS CONTACT FORM SUBMISSION ENGINE
       ========================================================== */
    const contactForm = document.getElementById('contact-form');
    const contactStatus = document.getElementById('contact-status');
    const contactFormBootedAt = Date.now();

    if (contactForm) {
        contactForm.addEventListener('submit', async (e) => {
            e.preventDefault();

            const submitBtn = document.getElementById('contact-submit-btn') || contactForm.querySelector('button[type="submit"]');
            const btnSpan = submitBtn ? submitBtn.querySelector('span') : null;
            const originalText = btnSpan ? btnSpan.textContent : 'Send Message';

            // Anti-Spam Honeypot check
            const honeypot = contactForm.querySelector('#b_company_website');
            if (honeypot && honeypot.value.trim() !== '') {
                contactForm.reset();
                if (contactStatus) {
                    contactStatus.className = 'contact-status success';
                    contactStatus.textContent = translations[currentLang]['contact.successMsg'];
                }
                return;
            }

            const nameInput = contactForm.querySelector('#name');
            const emailInput = contactForm.querySelector('#email');
            const phoneInput = contactForm.querySelector('#phone');
            const reasonInput = contactForm.querySelector('#reason');
            const storeInput = contactForm.querySelector('#store');
            const messageInput = contactForm.querySelector('#message');

            if (!nameInput.value.trim() || !emailInput.value.trim() || !messageInput.value.trim()) {
                if (contactStatus) {
                    contactStatus.className = 'contact-status error';
                    contactStatus.textContent = currentLang === 'es'
                        ? 'Por favor completa todos los campos obligatorios (*).'
                        : 'Please complete all required fields (*).';
                }
                return;
            }

            if (submitBtn) submitBtn.disabled = true;
            if (btnSpan) btnSpan.textContent = translations[currentLang]['contact.sending'];
            if (contactStatus) {
                contactStatus.className = 'contact-status';
                contactStatus.textContent = '';
            }

            try {
                const payload = {
                    name: nameInput.value.trim(),
                    email: emailInput.value.trim(),
                    phone: phoneInput ? phoneInput.value.trim() : '',
                    reason: reasonInput ? reasonInput.value : 'general',
                    store: storeInput ? storeInput.value : '',
                    message: messageInput.value.trim(),
                    b_company_website: honeypot ? honeypot.value : '',
                    _tg_dwell_ms: Math.max(0, Date.now() - contactFormBootedAt),
                    _tg_wd: (typeof navigator !== 'undefined' && navigator.webdriver === true) ? 1 : 0
                };

                const isLocalStatic = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
                let response = await fetch(isLocalStatic ? 'https://tacosgavilan.com/api/contact/' : '/api/contact/', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });

                let result = {};
                try {
                    result = await response.json();
                } catch (_) {}

                if (response.ok && (result.ok || result.success)) {
                    contactForm.reset();
                    if (contactStatus) {
                        contactStatus.className = 'contact-status success';
                        const baseMsg = translations[currentLang]['contact.successMsg'];
                        const refSuffix = result.reference_id
                            ? (currentLang === 'es'
                                ? ` (ID de Confirmación: ${result.reference_id} | Fecha/Hora UTC: ${result.submitted_at || ''})`
                                : ` (Confirmation Reference ID: ${result.reference_id} | UTC Timestamp: ${result.submitted_at || ''})`)
                            : '';
                        contactStatus.textContent = baseMsg + refSuffix;
                    }
                    if (btnSpan) btnSpan.textContent = translations[currentLang]['contact.sent'];
                } else {
                    if (contactStatus) {
                        contactStatus.className = 'contact-status error';
                        contactStatus.textContent = result.error || translations[currentLang]['contact.errorMsg'];
                    }
                }
            } catch (err) {
                if (contactStatus) {
                    contactStatus.className = 'contact-status error';
                    contactStatus.textContent = translations[currentLang]['contact.errorMsg'];
                }
            } finally {
                if (submitBtn) submitBtn.disabled = false;
                setTimeout(() => {
                    if (btnSpan) btnSpan.textContent = translations[currentLang]['contact.send'];
                }, 3500);
            }
        });
    }

    /* ==========================================================
       11. BILINGUAL DICTIONARY & SAFE DOM TRANSLATION ENGINE
       ========================================================== */
    const translations = {
        en: {
            'a11y.skipToContent': 'Skip to main content',

            // Navigation
            'nav.home':      'Home',
            'nav.about':     'About',
            'nav.menu':      'Menu',
            'nav.catering':  'Fiesta Platter',
            'nav.locations': 'Locations',
            'nav.contact':   'Contact',
            'nav.blog':      'Blog',
            'nav.hours':     'Hours',
            'nav.order':     'Order Now',

            // Hero
            'hero.badge':    '<span class="badge-part">Tradition Since 1992</span><span class="badge-sep" aria-hidden="true"> · </span><span class="badge-part">15 Locations in Southern California</span>',
            'hero.title':    'Authentic\nMexican Food',
            'hero.subtitle': 'Since 1992 · 15 Locations · Los Angeles & Southern California',
            'hero.orderBtn': 'Order Online',
            'hero.menuBtn':  'View Menu',

                        // Showcase
            'showcase.title':        'Traditional Specialties',
            'showcase.asada':        '<span class="showcase-lockup showcase-lockup--los-tacos"><span class="showcase-lockup-top">Los</span> <span class="showcase-lockup-main">Tacos</span></span>',
            'showcase.burritos':     '<span class="showcase-lockup showcase-lockup--el-burrito"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'showcase.superBurrito': '<span class="showcase-lockup showcase-lockup--super-burrito"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'showcase.mulitas':      '<span class="showcase-lockup showcase-lockup--las-mulitas"><span class="showcase-lockup-top">Las</span> <span class="showcase-lockup-main">Mulitas</span></span>',
            'showcase.tortas':       '<span class="showcase-lockup showcase-lockup--la-torta"><span class="showcase-lockup-top">La</span> <span class="showcase-lockup-main">Torta</span></span>',
            'showcase.platos':       '<span class="showcase-lockup showcase-lockup--el-plato"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Plato</span></span>',
            'showcase.sopes':        '<span class="showcase-lockup showcase-lockup--los-sopes"><span class="showcase-lockup-top">Los</span> <span class="showcase-lockup-main">Sopes</span></span>',
            'showcase.nachos':       '<span class="showcase-lockup showcase-lockup--super-nachos"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Nachos</span></span>',
            'showcase.quesadillas':  '<span class="showcase-lockup showcase-lockup--super-quesadilla"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Quesadilla</span></span>',

            // About
            'about.tag':       'TRADITION & PASSION',
            'about.title':     'Our Story',
            'about.p1':        'Since 1992, Tacos Gavilan has been bringing the authentic taste of Mexico to Los Angeles. What started as a single taqueria has grown into 15 locations serving thousands of families every day.',
            'about.p2':        'We pride ourselves on using traditional recipes and cooking with passion. From our al pastor to our signature salsas, every meal reflects decades of culinary dedication.',
            'about.locations': 'Locations',
            'about.since':     'Since',
            'about.meats':     'Meat Options',

            // Menu (Homepage & Menu Page)
            'menu.tag':        'AUTHENTIC MEXICAN FOOD',
            'menu.title':      'Our Menu',
            'menu.subtitle':   'Generational Mexican recipes made fresh daily. Order for pickup at any of our 15 locations.',
            'menu.orderOnlineBtn': 'Order Online',

            // Menu Categories Tabs
            'menu.tab.tacos':       'Tacos',
            'menu.tab.burritos':    'Burritos',
            'menu.tab.quesadillas': 'Quesadillas',
            'menu.tab.mulitas':     'Mulitas',
            'menu.tab.sopes':       'Sopes',
            'menu.tab.tortas':      'Tortas',
            'menu.tab.platos':      'Platos',
            'menu.tab.nachos':      'Nachos',
            'menu.tab.drinks':      'Aguas Frescas',

            // Menu Page Food Items
            'menu.tacosTitle':        'Tacos',
            'menu.tacosDesc':         'Served Plain',
            'menu.burritosTitle':     'Burritos & Super Burritos',
            'menu.burritosDesc':      'Wrapped with Rice & Beans · Super includes sour cream, cheese, and guacamole',
            'menu.quesadillasTitle':  'Quesadillas & Super Quesadillas',
            'menu.quesadillasDesc':   'Choice of meat & melted cheese · Super includes sour cream, guacamole, and cheese',
            'menu.sopesTitle':        'Sopes',
            'menu.sopesDesc':         'A thick tortilla topped with beans, sour cream, and cheese',
            'menu.mulitasTitle':      'Mulitas & Super Mulitas',
            'menu.mulitasDesc':       'Meat served in-between two tortillas with melted cheese · Super includes guacamole and sour cream',
            'menu.tortasTitle':       'Tortas',
            'menu.tortasDesc':        'Choice of meat - Lettuce, Tomato, Mayo, Guacamole, Beans, and Cheese',
            'menu.platosTitle':       'Platos',
            'menu.platosDesc':        'Includes a small side salad, rice, beans, guacamole, and tortillas of your choice',
            'menu.nachosTitle':       'Super Nachos',
            'menu.nachosDesc':        'Choice of meat - Nacho cheese, sour cream, and guacamole',

            // Menu Meats Showcase
            'menu.meatsTitle':        'Available Meats',
            'menu.meatsSubtitle':     'Choose your favorite protein for any taco, burrito, quesadilla, mulita, sope, or plato.',
            'menu.meatAsada':         'Asada',
            'menu.meatAsadaSub':      'Grilled Beef',
            'menu.meatPastor':        'Al Pastor',
            'menu.meatPastorSub':     'Marinated Pork',
            'menu.meatPollo':         'Pollo',
            'menu.meatPolloSub':      'Grilled Chicken',
            'menu.meatCarnitas':      'Carnitas',
            'menu.meatCarnitasSub':   'Braised Pork',
            'menu.meatCabeza':        'Cabeza',
            'menu.meatCabezaSub':     'Steamed Beef Head',
            'menu.meatLengua':        'Lengua',
            'menu.meatLenguaSub':     'Steamed Beef Tongue',
            'menu.meatBuche':         'Buche',
            'menu.meatBucheSub':      'Grilled Pork Maw',
            'menu.meatChorizo':       'Chorizo',
            'menu.meatChorizoSub':    'Mexican Sausage',

            // Menu Sides & Drinks
            'menu.sidesTitle':        'Traditional Sides / Guarniciones',
            'menu.sideRice':          'Seasoned red rice',
            'menu.sideBeans':         'Slow-simmered pinto beans',
            'menu.sideGuac':          'Fresh mashed avocados and lime',
            'menu.sideCrema':         'Authentic Mexican sour cream',
            'menu.sideCheese':        'Crumbled Mexican artisan cheese',
            'menu.sideChips':         'House-made chips & roasted salsa',
            'menu.drinksTitle':       'Aguas Frescas & Drinks',
            'menu.drinkHorchata':     'Sweet rice, cinnamon & milk',
            'menu.drinkJamaica':      'Tart hibiscus flower tea',
            'menu.drinkPina':         'Refreshing sweet pineapple agua fresca',
            'menu.drinkTamarindo':    'Tangy tamarind pulp infusion',
            'menu.drinkChampurrado':  'Traditional hot Mexican spiced chocolate',
            'menu.drinkSodas':        'Jarritos, Coca-Cola Mexicana',
            'menu.drinkCoffee':       'Fresh Coffee & Bottled Water',

            // Menu Legacy Individual Keys
            'menu.tacos.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Asada</span></span>',
            'menu.tacos.desc': 'Grilled Beef Taco - Served Plain',
            'menu.tacoPastor.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Pastor</span></span>',
            'menu.tacoPastor.desc': 'Marinated Pork Taco - Served Plain',
            'menu.tacoPollo.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Pollo</span></span>',
            'menu.tacoPollo.desc': 'Grilled Chicken Taco - Served Plain',
            'menu.tacoCarnitas.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Carnitas</span></span>',
            'menu.tacoCarnitas.desc': 'Braised Pork Taco - Served Plain',
            'menu.tacoCabeza.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Cabeza</span></span>',
            'menu.tacoCabeza.desc': 'Steamed Beef Head Taco - Served Plain',
            'menu.tacoLengua.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Lengua</span></span>',
            'menu.tacoLengua.desc': 'Steamed Beef Tongue Taco - Served Plain',
            'menu.tacoBuche.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Buche</span></span>',
            'menu.tacoBuche.desc': 'Grilled Pork Maw Taco - Served Plain',
            'menu.tacoChorizo.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Chorizo</span></span>',
            'menu.tacoChorizo.desc': 'Mexican Sausage Taco - Served Plain',
            'menu.tacoPlate.name': '<span class="showcase-lockup showcase-lockup--taco-plate"><span class="showcase-lockup-top">Taco</span> <span class="showcase-lockup-main">Plate</span></span>',
            'menu.tacoPlate.desc': 'Three Tacos Of Your Choice - Served Plain - Accompanied By Beans And Rice',
            'menu.burrito.name': '<span class="showcase-lockup showcase-lockup--el-burrito"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'menu.burrito.desc': 'Choice of meat - Wrapped with Rice and Beans',
            'menu.superBurrito.name': '<span class="showcase-lockup showcase-lockup--super-burrito"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'menu.superBurrito.desc': 'Choice of meat - Includes rice, beans, sour cream, cheese, and guacamole',
            'menu.quesadilla.name': '<span class="showcase-lockup showcase-lockup--la-quesadilla"><span class="showcase-lockup-top">La</span> <span class="showcase-lockup-main">Quesadilla</span></span>',
            'menu.quesadilla.desc': 'Grilled meat and melted cheese',
            'menu.superQuesadilla.name': '<span class="showcase-lockup showcase-lockup--super-quesadilla"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Quesadilla</span></span>',
            'menu.superQuesadilla.desc': 'Choice of meat - Sour cream, guacamole, and melted cheese',
            'menu.mulita.name': '<span class="showcase-lockup showcase-lockup--las-mulitas"><span class="showcase-lockup-top">Las</span> <span class="showcase-lockup-main">Mulitas</span></span>',
            'menu.mulita.desc': 'Meat served in-between two tortillas with melted cheese',
            'menu.superMulita.name': '<span class="showcase-lockup showcase-lockup--super-mulita"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Mulita</span></span>',
            'menu.superMulita.desc': 'Meat served in-between two tortillas with melted cheese, guacamole, and sour cream',
            'menu.sopes.name': '<span class="showcase-lockup showcase-lockup--los-sopes"><span class="showcase-lockup-top">Los</span> <span class="showcase-lockup-main">Sopes</span></span>',
            'menu.sopes.desc': 'A thick tortilla topped with beans, sour cream, and cheese',
            'menu.torta.name': '<span class="showcase-lockup showcase-lockup--la-torta"><span class="showcase-lockup-top">La</span> <span class="showcase-lockup-main">Torta</span></span>',
            'menu.torta.desc': 'Choice of meat - Lettuce, Tomato, Mayo, Guacamole, Beans, and Cheese',
            'menu.plato.name': '<span class="showcase-lockup showcase-lockup--el-plato"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Plato</span></span>',
            'menu.plato.desc': 'Includes a small side salad, rice, beans, guacamole, and tortillas of your choice',
            'menu.nachos.name': '<span class="showcase-lockup showcase-lockup--super-nachos"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Nachos</span></span>',
            'menu.nachos.desc': 'Choice of meat - Nacho cheese, sour cream, and guacamole',
            'menu.horchata.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Horchata</span></span>',
            'menu.horchata.desc': 'Sweet rice milk drink with cinnamon and vanilla.',
            'menu.jamaica.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Jamaica</span></span>',
            'menu.jamaica.desc': 'Hibiscus flower infusion with a vibrant red hue and a subtly sweet, tart flavor.',
            'menu.pina.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Piña</span></span>',
            'menu.pina.desc': 'Refreshing tropical pineapple agua fresca made with sweet, ripe pineapple and served ice-cold.',
            'menu.tamarindo.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Tamarindo</span></span>',
            'menu.tamarindo.desc': 'Traditional Mexican tamarind agua fresca, tart, sweet, and served cold over ice.',
            'menu.meatCalloutTitle': 'Available Meats',
            'menu.meatList': 'Asada · Al Pastor · Pollo · Carnitas · Cabeza · Lengua · Buche · Chorizo',
            'menu.meatOptions': '8 Meat Options Available for Every Dish',

            // Fiesta Platter (Homepage & Fiesta Page)
            'fiesta.badge':            'CATERING & BANQUETS',
            'fiesta.title':            'Fiesta Platters',
            'fiesta.subtitle':         'Catering for your special events',
            'fiesta.desc':             'Authentic Mexican food catering for parties, corporate events, and family gatherings. Made fresh and ready to serve.',
            'fiesta.f1':               'Serves 15 to 40 people with generous portions',
            'fiesta.f2':               'Choice of traditional meats, rice, beans & fresh salsas',
            'fiesta.f3':               'Warm handmade corn tortillas included with every order',
            'fiesta.f4':               'Ready for pickup in under 1 hour at your nearest location',
            'fiesta.btn':              'Explore Fiesta Platters',
            'fiesta.heroTitle':        'Our Famous <span>Fiesta Platter</span>',
            'fiesta.heroLead':         'Authentic Mexican taquiza catering made simple! Same-day ordering is available for pickup at all 15 locations. Order as little as 1 hour in advance for group sizes from 15 to 40 people.',
            'fiesta.orderToastBtn':    'Order Online',
            'fiesta.packagesTitle':    'Catering Packages by Group Size',
            'fiesta.packagesSubtitle': 'Each package includes your choice of meats, Mexican rice, refried pinto beans, Agua Fresca, corn or flour tortillas, red & green salsas, condiments, and utensils.',
            'fiesta.pkg15Title':       '15 – 20 People',
            'fiesta.pkg15Desc':        '6 lbs Meat · 3 lbs Rice & Beans · 3 Gallons Agua Fresca',
            'fiesta.pkg20Title':       '20 – 25 People',
            'fiesta.pkg20Desc':        '7.5 lbs Meat · 4 lbs Rice & Beans · 4 Gallons Agua Fresca',
            'fiesta.pkg25Title':       '25 – 30 People',
            'fiesta.pkg25Desc':        '10 lbs Meat · 6 lbs Rice & Beans · 5 Gallons Agua Fresca',
            'fiesta.pkg30Title':       '30 – 40 People',
            'fiesta.pkg30Desc':        '12 lbs Meat · 10 lbs Rice & Beans · 6 Gallons Agua Fresca',
            'fiesta.orderBtn':         'Order Online',
            'fiesta.whatsIncludedTitle': 'What\'s Included in Every Fiesta Platter',
            'fiesta.incMeatsTitle':    'Meat of Choice (6 to 12 lbs)',
            'fiesta.incMeatsDesc':     'Choose from Carne Asada, Pollo (Chicken), or Al Pastor freshly grilled to order.',
            'fiesta.incSidesTitle':    'Mexican Rice & Pinto Beans',
            'fiesta.incSidesDesc':     '3 to 10 lbs of seasoned Mexican rice and 3 to 10 lbs of slow-cooked refried pinto beans.',
            'fiesta.incTortillasTitle':'Corn or Flour Tortillas',
            'fiesta.incTortillasDesc': '2 to 5 packs of Corn Tortillas (10 to 25 Dozen) or 5 to 12 packs of Flour Tortillas (5 to 12 Dozen).',
            'fiesta.incGarnishTitle':  'Salsas & Condiments',
            'fiesta.incGarnishDesc':   'Red & green salsa packets, chopped cilantro & onion packets, limes, and pickled carrots & jalapeños.',
            'fiesta.incUtensilsTitle': 'Plates, Forks, Spoons, Cups & Napkins',
            'fiesta.incUtensilsDesc':  '30 to 50 plates, 15 to 25 forks & spoons, 20 to 40 cups, and 1 to 3 packs of napkins.',
            'fiesta.incChipsTitle':    'Agua Fresca (3 to 6 Gallons)',
            'fiesta.incChipsDesc':     '3 to 6 gallons of Agua Fresca of your choice: Jamaica, Horchata, Piña, or Tamarindo.',
            'fiesta.stepsH2': '5 Easy Steps to Order Your Taquiza',
            'fiesta.s1Title': 'Choose Store',
            'fiesta.s1Desc': 'Select your nearest Tacos Gavilan location for pickup.',
            'fiesta.s2Title': 'Group Size',
            'fiesta.s2Desc': 'Pick the package that matches your guest count (15 to 40+).',
            'fiesta.s3Title': 'Choose Meats',
            'fiesta.s3Desc': 'Select Carne Asada, Pollo (Chicken), or Al Pastor.',
            'fiesta.s4Title': 'Pick Up',
            'fiesta.s4Desc': 'Hot, freshly prepared food ready in as little as 1 hour.',
            'fiesta.s5Title': '¡Disfruta!',
            'fiesta.s5Desc': 'Authentic street taco experience at your event!',
            'fiesta.incTag': 'EVERYTHING INCLUDED',
            'fiesta.incTitle': 'What Comes With Every Fiesta Platter',
            'fiesta.incSubtitle': 'Every Fiesta Platter is prepared fresh to order with exact portions of meats, rice, beans, Agua Fresca, tortillas, salsas, condiments, and complete serving utensils.',
            'fiesta.boxMeatsH': 'Meat of Choice (6 to 12 lbs)',
            'fiesta.boxMeatsP': 'Your choice of freshly grilled Carne Asada, Pollo (Chicken), or Al Pastor served hot in aluminum party trays.',
            'fiesta.boxSidesH': 'Mexican Rice, Beans & Tortillas',
            'fiesta.boxSidesP': 'Traditional Mexican rice (3 to 10 lbs), refried pinto beans (3 to 10 lbs), and warm Corn or Flour tortillas.',
            'fiesta.boxSalsasH': 'Salsas & Condiments',
            'fiesta.boxSalsasP': 'Signature Red & Green salsas, chopped cilantro & white onion packets, fresh limes, and pickled carrots & jalapeños.',
            'fiesta.boxDrinksH': 'Aguas Frescas & Utensils',
            'fiesta.boxDrinksP': '3 to 6 Gallons of Agua Fresca (Jamaica, Horchata, Piña, or Tamarindo) plus plates, forks, spoons, cups, and napkins.',
            'fiesta.exclusiveH3': 'Online Ordering Exclusively',
            'fiesta.exclusiveP': 'To guarantee fast preparation and accurate scheduling, all catering and Fiesta Platter orders are placed exclusively through our official online ordering platform. Select your nearest restaurant, configure your party size, and schedule pickup directly.',
            'fiesta.contactBtn': 'Questions? Contact Us',
            'fiesta.stepsTitle':       'How to Order Your Fiesta Platter in 5 Easy Steps',
            'fiesta.step1Title':       'Choose Your Package Size',
            'fiesta.step1Desc':        'Select from 15-20, 20-25, 25-30, or 30-40 people depending on your guest count.',
            'fiesta.step2Title':       'Pick Your Meats & Fixings',
            'fiesta.step2Desc':        'Select your protein combinations and let us know your tortilla preferences.',
            'fiesta.step3Title':       'Select Your Nearest Store',
            'fiesta.step3Desc':        'Pick from any of our 15 Southern California locations for fast pickup.',
            'fiesta.step4Title':       'Place Order Online',
            'fiesta.step4Desc':        'Order directly online with as little as 1 hour advance notice.',
            'fiesta.step5Title':       'Pickup Hot & Fresh',
            'fiesta.step5Desc':        'Arrive at your chosen location, pick up your packaged trays, and enjoy the party!',

            // Locations (Homepage & Directory)
            'locations.tag':          '15 SOUTHERN CALIFORNIA RESTAURANTS',
            'locations.title':        'Find Your Nearest Tacos Gavilan',
            'locations.subtitle':     '',
            'locations.mapBtn':       'View Interactive Map',
            'locations.mapTitle':     'Interactive Store Locator',
            'locations.orderBtn':     'Order Now',
            'locations.detailsBtn':   'Details',
            'locations.directions':   'Directions',
            'locations.storeDetails': 'Store Details',
            'locations.hoursBadge':   '15 Southern California Locations',
            'locations.hoursOpenDaily': 'Open Daily',
            'locations.searchPlaceholder': 'Search by city, address or zip...',
            'order.pickup':           'Pickup',
            'order.delivery':         'Delivery',
            'order.modalKicker':      'TACOS GAVILAN · 15 LOCATIONS',
            'order.modalTitle':       'Order Online',
            'order.modalSubtitle':    'Choose Pickup or Delivery and select your restaurant.',
            'order.searchPlaceholder': 'Search by city, cross streets, or ZIP...',
            'order.nearestBtn':       'Nearest Location',
            'order.locating':         'Locating...',
            'order.orderPickup':      'Order Pickup',
            'order.orderDelivery':    'Order Delivery',
            'order.openUntil':        'Open until',
            'order.opensAt':          'Opens at',
            'order.opensTomorrowAt':  'Opens tomorrow at',
            'order.noMatches':        'No locations match your search.',
            'order.geoUnavailable':   'Location unavailable — select any restaurant below.',

            // Interactive Map
            'map.findMe':          'Find Me',
            'map.themeDark':       'Dark',
            'map.themeLight':      'Light',
            'map.themeSatellite':  'Satellite',
            'map.errorTitle':      'Map Unavailable',
            'map.errorDesc':       'The interactive map could not be loaded at this time. You can still view store addresses and order online below.',
            'map.retry':           'Retry Map',
            'map.milesFromYou':    'miles from you',
            'map.popupOrder':      'Order Online',
            'map.popupDirections': 'Directions',

            // Contact
            'contact.title':               'Get in Touch',
            'contact.subtitle':            'Have questions about catering, fiesta platters, accessibility, or privacy rights? We\'d love to hear from you.',
            'contact.name':                'Name *',
            'contact.email':               'Email *',
            'contact.phone':               'Phone (Optional)',
            'contact.reason':              'Topic / Request Type *',
            'contact.reasonGeneral':       'General Inquiry',
            'contact.reasonCatering':      'Fiesta / Catering',
            'contact.reasonFeedback':      'Customer Feedback',
            'contact.reasonEmployment':    'Employment / Careers Inquiry',
            'contact.reasonAccessibility': 'Website Accessibility / ADA Assistance',
            'contact.reasonCcpaKnow':      'Privacy Request: Right to Know / Access (CCPA)',
            'contact.reasonCcpaDelete':    'Privacy Request: Right to Delete (CCPA)',
            'contact.reasonCcpaCorrect':   'Privacy Request: Right to Correct (CCPA)',
            'contact.reasonCcpaOptOut':    'Privacy Request: Opt-Out of Sale/Sharing (CCPA)',
            'contact.reasonCcpaAgent':     'Privacy Request: Authorized Agent / Appeal',
            'contact.reasonOther':         'Other Inquiry',
            'contact.store':               'Nearest Store (Optional)',
            'contact.storeSelect':         'Select a location...',
            'contact.message':             'Message *',
            'contact.noticeAtCollection':  '<strong>California Notice at Collection:</strong> We collect the name, email, phone number, store preference, and message you submit solely to respond to your inquiry or process your privacy request. We do not sell or share form submissions for advertising. Please <strong>do not submit sensitive personal information</strong> (such as Social Security numbers, payment card numbers, government IDs, or medical/health details) in this form. Review our <a href="/privacy/#notice-at-collection" style="color:#FFC72C;text-decoration:underline;">Notice at Collection</a>, <a href="/privacy/" style="color:#FFC72C;text-decoration:underline;">Privacy Policy</a>, and <a href="/privacy-choices/" style="color:#FFC72C;text-decoration:underline;">Your Privacy Choices</a>.',
            'contact.privacyNotice':       'By submitting, you agree to our <a href="/privacy/#notice-at-collection" id="contact-privacy-link">Privacy Policy &amp; Notice at Collection</a>.',
            'contact.send':                'Send Message',
            'contact.sending':             'Sending...',
            'contact.sent':                'Message Sent!',
            'contact.successMsg':          'Thank you! Your submission has been received by Tacos Gavilan.',
            'contact.errorMsg':            'Could not send message. Please verify your details or email us at support@tacosgavilan.com.',

            // Contact Page Details
            'contact.tag':                 'Get In Touch',
            'contact.lead':                'Have questions about our menu, catering, dining experience, accessibility, or California privacy rights? Reach out to our corporate team or send us a request below.',
            'contact.guestSupport':        'Guest Support & Inquiries',
            'contact.corporateOffice':     'Corporate Office',
            'contact.addressLabel':        'Headquarters Address',
            'contact.phoneLabel':          'Telephone',
            'contact.emailLabel':          'Email Inquiries & Privacy Requests',
            'contact.storeOrdersLabel':    'Phone Orders & Store Inquiries',
            'contact.storeOrdersDesc':     'To place phone orders or speak directly with a restaurant, please call your nearest location directly.',
            'contact.officeHoursLabel':    'Office Support Hours',
            'contact.officeHoursValue':    'Monday – Friday: 8:00 AM – 5:00 PM',
            'contact.restaurantHoursLabel':'Hours of Operation',
            'contact.restaurantHoursValue':'Open Daily 8:00 AM – Late Night (Hours vary by location)',
            'contact.restaurantHoursDesc': 'Open daily for lunch, dinner, and late night. Hours vary by location with drive-thru service at select stores.',
            'contact.viewAllStores':       'View All 15 Store Locations & Phone Numbers',
            'contact.sendMessageTitle':    'Send Us a Message',
            'contact.fieldName':           'Full Name *',
            'contact.fieldEmail':          'Email Address *',
            'contact.fieldPhone':          'Phone Number (Optional)',
            'contact.fieldStore':          'Store Location (Optional)',
            'contact.fieldType':           'Inquiry Subject / Privacy Request Type',
            'contact.fieldMessage':        'Message *',
            'contact.fieldMessagePlaceholder': 'How can we help you?',
            'contact.submitBtn':           'Send Message',
            'contact.optCorporate':        'Corporate / General Inquiry',
            'contact.optCatering':         'Catering & Fiesta Platters',
            'contact.optFeedback':         'Customer Feedback & Guest Experience',
            'contact.optMedia':            'Corporate & Media',
            'contact.optOther':            'Other',

            // Blog
            'blog.tag':                    'Stories & News',
            'blog.title':                  'Tacos Gavilan Blog',
            'blog.lead':                   'Explore our culinary roots, authentic recipes, holiday fiesta catering guides, and community initiatives in Southern California.',
            'blog.readArticle':            'Read Article →',
            'blog.post1Title': 'The Best Champurrado Near Me',
            'blog.post1Desc': 'During a chilly night, nothing beats peak coziness with a warm cup of authentic Mexican champurrado. Discover the history and where to find the best champurrado in Southern California.',
            'blog.post2Title': 'Mexico Celebrates with a Taquiza',
            'blog.post2Desc': 'Taquiza, also known as a taco party, is a highlight of gatherings, celebrations, holidays, and family in the Mexican tradition. Learn how the Taquiza tradition is reborn in Los Angeles.',
            'blog.post3Title': 'History of Tacos Gavilan',
            'blog.post3Desc': 'Founded on the corner of Gage & Main in Los Angeles in 1992, Tacos Gavilan has grown into a beloved Southern California fast-casual Mexican food icon across 15 locations.',
            'blog.post4Title': 'First Annual Taco Eating Contest Celebrates Hispanic Heritage Month',
            'blog.post4Desc': 'Tacos Gavilan celebrated Hispanic Heritage Month with its first annual taco eating contest, bringing together the community and donating to local educational programs.',
            'blog.post5Title': 'Tacos Gavilan Thanksgiving Fiesta Platter Is Here',
            'blog.post5Desc': 'Celebrate Thanksgiving this year with an authentic Mexican taquiza. Our Fiesta Platters provide generous portions of meats, tortillas, and sides ready for your family gathering.',
            'blog.post6Title': 'Top 5 Mexican Foods To Try In Azusa, CA',
            'blog.post6Desc': 'Looking for authentic Mexican food in Azusa? From freshly chopped street tacos to handcrafted sopes and mulitas, discover the top 5 specialties you must try.',
            'blog.post7Title': 'Discovering The Best Tacos In Los Angeles',
            'blog.post7Desc': 'Los Angeles is the taco capital of the United States. Explore how Tacos Gavilan preserves generational family recipes and traditional street taquería flavors.',
            'blog.read4Min': '4 min read',
            'blog.read5Min': '5 min read',

            'blog.catTraditions':          'Culinary Traditions',
            'blog.catCatering':            'Culture & Catering',
            'blog.catStory':               'Our Story',
            'blog.catCommunity':           'Community',
            'blog.catHoliday': 'Holiday Catering',
            'blog.catLocal': 'Local Guides',
            'blog.catGivingBack': 'Community & Giving Back',
            'blog.catReviews': 'Food Reviews',
            'blog.read3Min': '3 min read',

            'blog.minRead':                'min read',

            // Footer
            'footer.desc':               'Authentic Mexican food serving Southern California since 1992. From our family to yours — Ya está.',
            'footer.quickLinks':         'Quick Links',
            'footer.resourcesHeading':   'Resources & Archive',
            'footer.fiestaPlatters':     'Fiesta Platters',
            'footer.brochurePdf':        'Party Tray Brochure (PDF)',
            'footer.fullMenu':           'Full Menu Page',
            'footer.allLocations':       '15 Store Locations',
            'footer.blog':               'Official Gavilan Blog',
            'footer.hoursHeading':       'HOURS',
            'footer.hoursText':          'Hours vary by location — check your nearest restaurant',
            'footer.contactHeading':     'CONTACT',
            'footer.privacy':            'Privacy Policy',
            'footer.noticeAtCollection': 'Notice at Collection',
            'footer.terms':              'Terms of Use',
            'footer.accessibility':      'Accessibility',
            'footer.cookieSettings':     'Privacy Choices',
            'footer.dns':                'Your Privacy Choices (Do Not Sell or Share)',
            'footer.aboutText':          'Authentic Mexican food crafted with generational recipes since 1992. 15 locations across Southern California.',
            'footer.hours':              'Contact & Support',
            'footer.legal':              'Legal & Privacy',
            'footer.navigation':         'Navigation',
            'footer.privacyChoices':     'Your Privacy Choices',
            'footer.storePhoneDesc':     '15 Locations across Southern California',
            'footer.findStore':          'Find Your Store →',
            'footer.copyright':          '© 2026 Tacos Gavilan. All rights reserved.',

            // Cookies
            'cookie.title':      'California Privacy Notice & Cookie Choices (CCPA/CPRA)',
            'cookie.message':    'We use essential storage to operate this site. Non-essential analytics and advertising tags (Google Tag Manager, Meta Pixel, TikTok Pixel) remain blocked unless you grant consent. Under California law (CCPA/CPRA), you may opt out of the sale or sharing of personal information at any time.',
            'cookie.noticeLink': 'Read Notice at Collection',
            'cookie.accept':     'Accept All',
            'cookie.decline':    'Essential Only',
            'cookie.dns':        'Do Not Sell or Share',
            'cookie.prefs':      'Preferences',

            // Modals
            'privacy.title':        'Privacy Policy & California Notice at Collection (CCPA/CPRA)',
            'privacy.intro':        'Effective Date: October 16, 2026 · Last Updated: October 16, 2026 · Version: 2.1. Tacos Gavilan explains here what information this website collects, how it is protected, and how California residents can exercise their CCPA/CPRA privacy rights. Read the complete policy and Category Retention Table at /privacy/.',
            'privacy.h1':           '1. Information We Collect & Location Data',
            'privacy.p1':           'Our hosting and database infrastructure (Vercel, Supabase) processes technical request data (IP address, browser User-Agent, timestamp, language/accessibility preferences, and—only when Analytics consent is granted—anonymous first-party session telemetry). If you click the optional "Near Me" store locator button, your browser calculates distance to our 15 locations locally without transmitting or storing GPS coordinates on our servers. Online food orders and payments are processed on order.online (operated by DoorDash, Inc., integrated with Toast POS); we never collect payment card numbers on this website.',
            'privacy.formFieldsH':  '2. Contact, Catering, Employment & Privacy Requests (Notice at Collection)',
            'privacy.formFieldsP':  'When you submit our form, we collect your name, email, optional phone number, store preference, topic/request type, and message solely to respond to your inquiry or fulfill your CCPA request. We do not operate an automated marketing newsletter or resume upload portal on this site. Please do not submit sensitive personal information (SSN, payment cards, health data). See /privacy/#notice-at-collection.',
            'privacy.retentionH':   '3. Data Retention, Security Safeguards & Breach Notification',
            'privacy.retentionP':   'CCPA privacy request records are retained for at least 24 months pursuant to 11 CCR § 7101(a); general contact inquiries are retained only for the duration reasonably necessary to address and resolve your inquiry unless earlier deletion is requested (see /privacy/#data-table). We use reasonable administrative, technical, and organizational safeguards appropriate to the information processed, and will investigate and notify affected individuals of security incidents as required by applicable law.',
            'privacy.h2':           '4. Cookies, Prior-Consent Gating & Global Privacy Control (GPC)',
            'privacy.p2':           'Tacos Gavilan does not sell personal information for monetary consideration. Non-essential analytics and advertising tags (Google Tag Manager GTM-WW2N58Z, Meta Pixel, TikTok Pixel) are blocked by default until you grant consent, and are automatically disabled when a Global Privacy Control (navigator.globalPrivacyControl === true) signal or Opt-Out is active.',
            'privacy.rightsH':      '5. Your California Privacy Rights (CCPA / CPRA)',
            'privacy.rightsP':      'California residents have the Right to Know/Access, Delete, Correct, Opt Out of Sale/Sharing, Limit Sensitive Info, and Non-Discrimination, including via an Authorized Agent. Submit requests via our Contact Form (receiving a confirmation Reference ID and timestamp) or email support@tacosgavilan.com.',

            'terms.title': 'Terms of Use & Ordering Disclosures',
            'terms.intro': 'Effective Date: October 16, 2026 · Last Updated: October 16, 2026 · Version: 2.1. By accessing or using https://tacosgavilan.com, operated by Tacos Gavilan across our 15 Southern California restaurant locations, you agree to these Terms of Use. Full Terms of Use available at /terms/.',
            'terms.h1':    '1. Online Ordering (order.online / DoorDash & Toast POS), Pricing & Refunds',
            'terms.p1':    'Online ordering links direct you to order.online (operated by DoorDash, Inc.) integrated with our Toast POS system. Payment processing and delivery dispatch are handled by DoorDash/Toast; food preparation is performed by the selected Tacos Gavilan restaurant. Prices, Fiesta Platter packages, and availability may vary by store and between in-store and delivery platforms. When a store is closed, ordering is disabled for that store. For order issues or refund requests, contact the fulfilling restaurant directly by telephone or via /contact/.',
            'terms.h2':    '2. Food Allergen & Shared Kitchen Cross-Contact Notice',
            'terms.p2':    'Menu items and ingredients may change without notice. Food is prepared in shared commercial kitchens handling wheat/gluten, milk/dairy, eggs, soy, sesame, and meats. Because of shared cooking equipment and prep surfaces, Tacos Gavilan cannot guarantee that any menu item is 100% free of allergens. Guests with severe allergies must consult the restaurant before ordering.',
            'terms.h3':    '3. Intellectual Property, Disclaimers & Governing Law',
            'terms.p3':    'All content and trademarks ("Tacos Gavilan", "Ya está.") are owned by Tacos Gavilan. The website is provided on an "AS IS" and "AS AVAILABLE" basis to the fullest extent permitted by law. Liability limitations, indemnification, and California governing law provisions are detailed on our full Terms of Use page (/terms/).',

            'accessibility.title':        'Website Accessibility Statement (California & ADA)',
            'accessibility.intro':        'Effective Date: October 16, 2026 · Last Updated & Audited: November 21, 2026 · Version: 3.0 · Operator: Tacos Gavilan. Pursuant to ADA Title III (42 U.S.C. § 12182), the California Unruh Civil Rights Act (Cal. Civ. Code § 51), and the California Disabled Persons Act (§§ 54–54.1), Tacos Gavilan actively works toward WCAG 2.1 Level AA and WCAG 2.2 Level AA conformance.',
            'accessibility.h1':           'Native HTML5/ARIA, Hybrid Testing & Kore AI Voice Toolbar (Alt + A)',
            'accessibility.p1':           'We engineer semantic HTML5 landmarks, keyboard focus traps, and static HTML store cards tested with axe-core, Lighthouse, NVDA, VoiceOver, and TalkBack, supplemented by our optional Accessibility Toolbar (Alt + A) with our bilingual Kore AI neural female voice reader, 6 Smart Profiles, and Reading Mask. Third-party platforms (order.online / DoorDash, Toast POS, Uber Eats, Grubhub, Postmates, Google Maps) are operated independently.',
            'accessibility.lastUpdatedH': '15 Physical Restaurants, Drive-Thru, Service Animals & Live Phone / 711',
            'accessibility.lastUpdatedP': 'All 15 Southern California locations welcome trained service animals (Cal. Civ. Code § 54.1), maintain ADA accessible facilities, and offer telephone-assisted service at our 6 Drive-Thru locations (including Los Angeles (Central &amp; Washington)). For immediate phone assistance during store hours, call <a href="tel:+14247855535" style="color:#FFC72C;text-decoration:underline;">(424) 785-5535</a>, <a href="tel:+12137426677" style="color:#FFC72C;text-decoration:underline;">(213) 742-6677</a>, <a href="/locations/" style="color:#FFC72C;text-decoration:underline;">any of our 15 locations</a>, or dial <a href="tel:711" style="color:#FFC72C;text-decoration:underline;">711</a> (California Relay Service).',
            'accessibility.h2':           '24/7 Barrier Reporting & 1–2 Business Day Response SLA',
            'accessibility.p2':           'Email <a href="mailto:support@tacosgavilan.com?subject=Website%20Accessibility%20Assistance" style="color:#FFC72C;text-decoration:underline;">support@tacosgavilan.com</a> (24/7) or submit our <a href="/contact/?reason=accessibility" style="color:#FFC72C;text-decoration:underline;">Online Accessibility Form (/contact/?reason=accessibility)</a> under "Website Accessibility / ADA Assistance" (response within 1–2 business days). Postal mail: Tacos Gavilan — Accessibility &amp; Guest Support, 5182 Malabar Street, Vernon, CA 90058.'
        },
        es: {
            'a11y.skipToContent': 'Saltar al contenido principal',

            // Navegación
            'nav.home':      'Inicio',
            'nav.about':     'Nosotros',
            'nav.menu':      'Menú',
            'nav.catering':  'Fiesta Platter',
            'nav.locations': 'Ubicaciones',
            'nav.contact':   'Contacto',
            'nav.blog':      'Blog',
            'nav.hours':     'Horas',
            'nav.order':     'Ordenar',

            // Hero
            'hero.badge':    '<span class="badge-part">Tradición Desde 1992</span><span class="badge-sep" aria-hidden="true"> · </span><span class="badge-part">15 Sucursales en el Sur de California</span>',
            'hero.title':    'Auténtica\nComida Mexicana',
            'hero.subtitle': 'Desde 1992 · 15 Sucursales · Los Ángeles y Sur de California',
            'hero.orderBtn': 'Ordenar en Línea',
            'hero.menuBtn':  'Ver Menú',

                        // Showcase
            'showcase.title':        'Especialidades Tradicionales',
            'showcase.asada':        '<span class="showcase-lockup showcase-lockup--los-tacos"><span class="showcase-lockup-top">Los</span> <span class="showcase-lockup-main">Tacos</span></span>',
            'showcase.burritos':     '<span class="showcase-lockup showcase-lockup--el-burrito"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'showcase.superBurrito': '<span class="showcase-lockup showcase-lockup--super-burrito"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'showcase.mulitas':      '<span class="showcase-lockup showcase-lockup--las-mulitas"><span class="showcase-lockup-top">Las</span> <span class="showcase-lockup-main">Mulitas</span></span>',
            'showcase.tortas':       '<span class="showcase-lockup showcase-lockup--la-torta"><span class="showcase-lockup-top">La</span> <span class="showcase-lockup-main">Torta</span></span>',
            'showcase.platos':       '<span class="showcase-lockup showcase-lockup--el-plato"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Plato</span></span>',
            'showcase.sopes':        '<span class="showcase-lockup showcase-lockup--los-sopes"><span class="showcase-lockup-top">Los</span> <span class="showcase-lockup-main">Sopes</span></span>',
            'showcase.nachos':       '<span class="showcase-lockup showcase-lockup--super-nachos"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Nachos</span></span>',
            'showcase.quesadillas':  '<span class="showcase-lockup showcase-lockup--super-quesadilla"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Quesadilla</span></span>',

            // Nosotros
            'about.tag':       'TRADICIÓN Y PASIÓN',
            'about.title':     'Nuestra Historia',
            'about.p1':        'Desde 1992, Tacos Gavilan ha llevado el auténtico sabor de México a Los Ángeles. Lo que comenzó como una taquería familiar ha crecido hasta convertirse en 15 sucursales que sirven a miles de familias todos los días.',
            'about.p2':        'Nos enorgullece cocinar con pasión y recetas tradicionales. Desde nuestro pastor marinado hasta nuestras salsas de la casa, cada platillo refleja décadas de entrega culinaria.',
            'about.locations': 'Sucursales',
            'about.since':     'Desde',
            'about.meats':     'Opciones de Carne',

            // Menú (Página de Inicio y Menú Completo)
            'menu.tag':        'AUTÉNTICA COMIDA MEXICANA',
            'menu.title':      'Nuestro Menú',
            'menu.subtitle':   'Recetas tradicionales mexicanas preparadas diariamente. Ordena para recoger en cualquiera de nuestras 15 sucursales.',
            'menu.orderOnlineBtn': 'Ordenar en Línea',

            // Pestañas de Menú
            'menu.tab.tacos':       'Tacos',
            'menu.tab.burritos':    'Burritos',
            'menu.tab.quesadillas': 'Quesadillas',
            'menu.tab.mulitas':     'Mulitas',
            'menu.tab.sopes':       'Sopes',
            'menu.tab.tortas':      'Tortas',
            'menu.tab.platos':      'Platos',
            'menu.tab.nachos':      'Nachos',
            'menu.tab.drinks':      'Aguas Frescas',

            // Platillos de Menú
            'menu.tacosTitle':        'Tacos',
            'menu.tacosDesc':         'Servidos solo con carne',
            'menu.burritosTitle':     'Burritos y Súper Burritos',
            'menu.burritosDesc':      'Envuelto con arroz y frijoles · Súper incluye crema, queso y guacamole',
            'menu.quesadillasTitle':  'Quesadillas y Súper Quesadillas',
            'menu.quesadillasDesc':   'Carne a tu elección y queso fundido · Súper incluye crema, guacamole y queso',
            'menu.sopesTitle':        'Sopes',
            'menu.sopesDesc':         'Tortilla gruesa cubierta con frijoles, crema y queso',
            'menu.mulitasTitle':      'Mulitas y Súper Mulitas',
            'menu.mulitasDesc':       'Carne servida entre dos tortillas con queso fundido · Súper incluye guacamole y crema',
            'menu.tortasTitle':       'Tortas',
            'menu.tortasDesc':        'Carne a tu elección - Lechuga, jitomate, mayonesa, guacamole, frijoles y queso',
            'menu.platosTitle':       'Platos',
            'menu.platosDesc':        'Incluye ensalada pequeña, arroz, frijoles, guacamole y tortillas a tu elección',
            'menu.nachosTitle':       'Súper Nachos',
            'menu.nachosDesc':        'Carne a tu elección - Queso nacho, crema y guacamole',

            // Carnes Disponibles
            'menu.meatsTitle':        'Carnes Disponibles',
            'menu.meatsSubtitle':     'Elige tu proteína favorita para cualquier taco, burrito, quesadilla, mulita, sope o plato.',
            'menu.meatAsada':         'Asada',
            'menu.meatAsadaSub':      'Carne de res asada',
            'menu.meatPastor':        'Al Pastor',
            'menu.meatPastorSub':     'Carne de cerdo marinada',
            'menu.meatPollo':         'Pollo',
            'menu.meatPolloSub':      'Pollo asado',
            'menu.meatCarnitas':      'Carnitas',
            'menu.meatCarnitasSub':   'Carne de cerdo sazonada',
            'menu.meatCabeza':        'Cabeza',
            'menu.meatCabezaSub':     'Cabeza de res al vapor',
            'menu.meatLengua':        'Lengua',
            'menu.meatLenguaSub':     'Lengua de res al vapor',
            'menu.meatBuche':         'Buche',
            'menu.meatBucheSub':      'Buche de cerdo a la plancha',
            'menu.meatChorizo':       'Chorizo',
            'menu.meatChorizoSub':    'Chorizo mexicano',

            // Guarniciones y Bebidas
            'menu.sidesTitle':        'Guarniciones Tradicionales',
            'menu.sideRice':          'Arroz rojo sazonado',
            'menu.sideBeans':         'Frijoles pintos a fuego lento',
            'menu.sideGuac':          'Aguacate fresco machacado con limón',
            'menu.sideCrema':         'Auténtica crema mexicana',
            'menu.sideCheese':        'Queso artesanal mexicano',
            'menu.sideChips':         'Totopos hechos en casa y salsa tatemada',
            'menu.drinksTitle':       'Aguas Frescas y Bebidas',
            'menu.drinkHorchata':     'Arroz dulce, canela y leche',
            'menu.drinkJamaica':      'Té refrescante de flor de jamaica',
            'menu.drinkPina':         'Agua fresca natural de piña dulce',
            'menu.drinkTamarindo':    'Infusión agridulce de pulpa de tamarindo',
            'menu.drinkChampurrado':  'Bebida tradicional de chocolate mexicano caliente',
            'menu.drinkSodas':        'Jarritos, Coca-Cola Mexicana',
            'menu.drinkCoffee':       'Café recién hecho y agua embotellada',

            // Platillos Clásicos
            'menu.tacos.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Asada</span></span>',
            'menu.tacos.desc': 'Taco de Carne Asada - Servido solo con carne',
            'menu.tacoPastor.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Pastor</span></span>',
            'menu.tacoPastor.desc': 'Taco de Cerdo Marinado - Servido solo con carne',
            'menu.tacoPollo.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Pollo</span></span>',
            'menu.tacoPollo.desc': 'Taco de Pollo Asado - Servido solo con carne',
            'menu.tacoCarnitas.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Carnitas</span></span>',
            'menu.tacoCarnitas.desc': 'Taco de Cerdo Sazonado - Servido solo con carne',
            'menu.tacoCabeza.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Cabeza</span></span>',
            'menu.tacoCabeza.desc': 'Taco de Cabeza de Res al Vapor - Servido solo con carne',
            'menu.tacoLengua.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Lengua</span></span>',
            'menu.tacoLengua.desc': 'Taco de Lengua de Res al Vapor - Servido solo con carne',
            'menu.tacoBuche.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Buche</span></span>',
            'menu.tacoBuche.desc': 'Taco de Buche de Cerdo - Servido solo con carne',
            'menu.tacoChorizo.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Chorizo</span></span>',
            'menu.tacoChorizo.desc': 'Taco de Chorizo Mexicano - Servido solo con carne',
            'menu.tacoPlate.name': '<span class="showcase-lockup showcase-lockup--menu-taco"><span class="showcase-lockup-top">Plato de</span> <span class="showcase-lockup-main">Tacos</span></span>',
            'menu.tacoPlate.desc': 'Tres tacos a tu elección - Servidos solo con carne - Acompañados de frijoles y arroz',
            'menu.burrito.name': '<span class="showcase-lockup showcase-lockup--el-burrito"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'menu.burrito.desc': 'Carne a tu elección - Envuelto con arroz y frijoles',
            'menu.superBurrito.name': '<span class="showcase-lockup showcase-lockup--super-burrito"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Burrito</span></span>',
            'menu.superBurrito.desc': 'Carne a tu elección - Incluye arroz, frijoles, crema, queso y guacamole',
            'menu.quesadilla.name': '<span class="showcase-lockup showcase-lockup--la-quesadilla"><span class="showcase-lockup-top">La</span> <span class="showcase-lockup-main">Quesadilla</span></span>',
            'menu.quesadilla.desc': 'Carne a tu elección y queso fundido',
            'menu.superQuesadilla.name': '<span class="showcase-lockup showcase-lockup--super-quesadilla"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Quesadilla</span></span>',
            'menu.superQuesadilla.desc': 'Carne a tu elección - Crema, guacamole y queso fundido',
            'menu.mulita.name': '<span class="showcase-lockup showcase-lockup--las-mulitas"><span class="showcase-lockup-top">Las</span> <span class="showcase-lockup-main">Mulitas</span></span>',
            'menu.mulita.desc': 'Carne servida entre dos tortillas con queso fundido',
            'menu.superMulita.name': '<span class="showcase-lockup showcase-lockup--super-mulita"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Mulita</span></span>',
            'menu.superMulita.desc': 'Carne servida entre dos tortillas con queso fundido, guacamole y crema',
            'menu.sopes.name': '<span class="showcase-lockup showcase-lockup--los-sopes"><span class="showcase-lockup-top">Los</span> <span class="showcase-lockup-main">Sopes</span></span>',
            'menu.sopes.desc': 'Tortilla gruesa cubierta con frijoles, crema y queso',
            'menu.torta.name': '<span class="showcase-lockup showcase-lockup--la-torta"><span class="showcase-lockup-top">La</span> <span class="showcase-lockup-main">Torta</span></span>',
            'menu.torta.desc': 'Carne a tu elección - Lechuga, jitomate, mayonesa, guacamole, frijoles y queso',
            'menu.plato.name': '<span class="showcase-lockup showcase-lockup--el-plato"><span class="showcase-lockup-top">El</span> <span class="showcase-lockup-main">Plato</span></span>',
            'menu.plato.desc': 'Incluye ensalada pequeña, arroz, frijoles, guacamole y tortillas a tu elección',
            'menu.nachos.name': '<span class="showcase-lockup showcase-lockup--super-nachos"><span class="showcase-lockup-top">Super</span> <span class="showcase-lockup-main">Nachos</span></span>',
            'menu.nachos.desc': 'Carne a tu elección - Queso nacho, crema y guacamole',
            'menu.horchata.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Horchata</span></span>',
            'menu.horchata.desc': 'Bebida tradicional de arroz con canela y vainilla.',
            'menu.jamaica.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Jamaica</span></span>',
            'menu.jamaica.desc': 'Infusión de flor de jamaica con color vibrante y sabor fresco agridulce.',
            'menu.pina.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Piña</span></span>',
            'menu.pina.desc': 'Refrescante agua fresca de piña natural, dulce y servida bien fría con hielo.',
            'menu.tamarindo.name': '<span class="showcase-lockup showcase-lockup--single"><span class="showcase-lockup-main">Tamarindo</span></span>',
            'menu.tamarindo.desc': 'Agua fresca tradicional de tamarindo, agridulce y servida bien fría.',
            'menu.meatCalloutTitle': 'Carnes Disponibles',
            'menu.meatList': 'Asada · Al Pastor · Pollo · Carnitas · Cabeza · Lengua · Buche · Chorizo',
            'menu.meatOptions': '8 Opciones de Carne Disponibles para Cada Platillo',

            // Fiesta Platter (Página de Inicio y Fiesta Platter)
            'fiesta.badge':            'BANQUETES Y FIESTAS',
            'fiesta.title':            'Charolas para Fiestas',
            'fiesta.subtitle':         'Banquetes para tus eventos especiales',
            'fiesta.desc':             'Auténtica comida mexicana para fiestas, eventos empresariales y reuniones familiares. Lista para disfrutar.',
            'fiesta.f1':               'Para 15 a 40 personas con porciones muy generosas',
            'fiesta.f2':               'Elección de carnes tradicionales, arroz, frijoles y salsas',
            'fiesta.f3':               'Tortillas de maíz hechas a mano incluidas en cada orden',
            'fiesta.f4':               'Lista para recoger en menos de 1 hora en tu sucursal más cercana',
            'fiesta.btn':              'Ver Charolas para Fiestas',
            'fiesta.heroTitle':        'Nuestras Famosas <span>Charolas para Fiesta</span>',
            'fiesta.heroLead':         '¡Auténtica taquiza mexicana fácil y rápida! Disponible para recoger el mismo día en nuestras 15 sucursales. Ordena con solo 1 hora de anticipación para grupos de 15 a 40 personas.',
            'fiesta.orderToastBtn':    'Ordenar en Línea',
            'fiesta.packagesTitle':    'Paquetes de Banquete por Tamaño de Grupo',
            'fiesta.packagesSubtitle': 'Cada paquete incluye tu elección de carnes, arroz mexicano, frijoles pintos refritos, Agua Fresca, tortillas de maíz o harina, salsas roja y verde, condimentos y utensilios.',
            'fiesta.pkg15Title':       '15 a 20 Personas',
            'fiesta.pkg15Desc':        '6 lbs de Carne · 3 lbs de Arroz y Frijol · 3 Galones de Agua Fresca',
            'fiesta.pkg20Title':       '20 a 25 Personas',
            'fiesta.pkg20Desc':        '7.5 lbs de Carne · 4 lbs de Arroz y Frijol · 4 Galones de Agua Fresca',
            'fiesta.pkg25Title':       '25 a 30 Personas',
            'fiesta.pkg25Desc':        '10 lbs de Carne · 6 lbs de Arroz y Frijol · 5 Galones de Agua Fresca',
            'fiesta.pkg30Title':       '30 a 40 Personas',
            'fiesta.pkg30Desc':        '12 lbs de Carne · 10 lbs de Arroz y Frijol · 6 Galones de Agua Fresca',
            'fiesta.orderBtn':         'Ordenar en Línea',
            'fiesta.whatsIncludedTitle': 'Qué Incluye Cada Charola Fiesta Platter',
            'fiesta.incMeatsTitle':    'Carne a Elegir (6 a 12 lbs)',
            'fiesta.incMeatsDesc':     'Elige entre Carne Asada, Pollo o Al Pastor recién asada al momento.',
            'fiesta.incSidesTitle':    'Arroz Mexicano y Frijoles Pintos',
            'fiesta.incSidesDesc':     'De 3 a 10 lbs de arroz rojo mexicano sazonado y de 3 a 10 lbs de frijoles pintos refritos.',
            'fiesta.incTortillasTitle':'Tortillas de Maíz o Harina',
            'fiesta.incTortillasDesc': 'De 2 a 5 paquetes de tortilla de maíz (10 a 25 docenas) o de 5 a 12 paquetes de harina (5 a 12 docenas).',
            'fiesta.incGarnishTitle':  'Salsas y Condimentos',
            'fiesta.incGarnishDesc':   'Sobres de salsa roja y verde, bolsitas de cebolla con cilantro fresco, limones y zanahorias con jalapeños.',
            'fiesta.incUtensilsTitle': 'Platos, Tenedores, Cucharas, Vasos y Servilletas',
            'fiesta.incUtensilsDesc':  'De 30 a 50 platos, 15 a 25 tenedores y cucharas, 20 a 40 vasos y 1 a 3 paquetes de servilletas.',
            'fiesta.incChipsTitle':    'Agua Fresca (3 a 6 Galones)',
            'fiesta.incChipsDesc':     'De 3 a 6 galones de Agua Fresca a elegir: Jamaica, Horchata, Piña o Tamarindo.',
            'fiesta.stepsH2': '5 Pasos Sencillos para Ordenar tu Taquiza',
            'fiesta.s1Title': 'Elige Sucursal',
            'fiesta.s1Desc': 'Selecciona tu sucursal más cercana para recoger.',
            'fiesta.s2Title': 'Tamaño de Grupo',
            'fiesta.s2Desc': 'Elige el paquete según tu número de invitados (15 a 40+ personas).',
            'fiesta.s3Title': 'Elige tus Carnes',
            'fiesta.s3Desc': 'Elige Carne Asada, Pollo o Al Pastor.',
            'fiesta.s4Title': 'Recoge en Tienda',
            'fiesta.s4Desc': 'Comida caliente y recién hecha lista en tan solo 1 hora.',
            'fiesta.s5Title': '¡Disfruta!',
            'fiesta.s5Desc': '¡Auténtica experiencia taquera en tu evento!',
            'fiesta.incTag': 'TODO INCLUIDO',
            'fiesta.incTitle': 'Qué Incluye Cada Charola Fiesta Platter',
            'fiesta.incSubtitle': 'Cada Fiesta Platter se prepara caliente al momento con las porciones exactas de carne, arroz, frijoles, Agua Fresca, tortillas, salsas, condimentos y utensilios completos.',
            'fiesta.boxMeatsH': 'Carne a Elegir (6 a 12 lbs)',
            'fiesta.boxMeatsP': 'Tu elección de Carne Asada, Pollo o Al Pastor recién asada en la parrilla y servida caliente en charolas para fiesta.',
            'fiesta.boxSidesH': 'Arroz Mexicano, Frijoles y Tortillas',
            'fiesta.boxSidesP': 'Arroz rojo mexicano tradicional (3 a 10 lbs), frijoles pintos refritos (3 a 10 lbs) y tortillas calientes de maíz o harina.',
            'fiesta.boxSalsasH': 'Salsas y Condimentos',
            'fiesta.boxSalsasP': 'Salsas roja y verde de la casa, bolsitas de cebolla con cilantro fresco, limones y zanahorias con chiles jalapeños en escabeche.',
            'fiesta.boxDrinksH': 'Aguas Frescas y Utensilios',
            'fiesta.boxDrinksP': 'De 3 a 6 galones de Agua Fresca (Jamaica, Horchata, Piña o Tamarindo), además de platos, tenedores, cucharas, vasos y servilletas.',
            'fiesta.exclusiveH3': 'Pedidos Exclusivamente en Línea',
            'fiesta.exclusiveP': 'Para garantizar una preparación rápida y puntualidad exacta, todos los pedidos de banquetes y Fiesta Platters se realizan exclusivamente a través de nuestra plataforma oficial de pedidos en línea. Selecciona tu sucursal más cercana, configura el tamaño de tu paquete y programa tu recolección directamente.',
            'fiesta.contactBtn': '¿Preguntas? Contáctanos',
            'fiesta.stepsTitle':       'Cómo Ordenar tu Charola en 5 Pasos Sencillos',
            'fiesta.step1Title':       'Elige el Tamaño del Paquete',
            'fiesta.step1Desc':        'Selecciona entre 15-20, 20-25, 25-30 o 30-40 personas según el número de invitados.',
            'fiesta.step2Title':       'Elige tus Carnes y Complementos',
            'fiesta.step2Desc':        'Selecciona tus combinaciones de carne y especifica tus preferencias de tortilla.',
            'fiesta.step3Title':       'Selecciona tu Sucursal Más Cercana',
            'fiesta.step3Desc':        'Elige cualquiera de nuestras 15 sucursales del Sur de California para recoger rápidamente.',
            'fiesta.step4Title':       'Realiza tu Pedido en Línea',
            'fiesta.step4Desc':        'Ordena directamente en línea con tan solo 1 hora de anticipación.',
            'fiesta.step5Title':       'Recoge Caliente y Fresco',
            'fiesta.step5Desc':        'Llega a tu sucursal seleccionada, recoge tus charolas empaquetadas ¡y a disfrutar la fiesta!',

            // Ubicaciones
            'locations.tag':          '15 RESTAURANTES EN EL SUR DE CALIFORNIA',
            'locations.title':        'Encuentra tu Tacos Gavilan Más Cercano',
            'locations.subtitle':     '',
            'locations.mapBtn':       'Ver Mapa Interactivo',
            'locations.mapTitle':     'Localizador Interactivo de Sucursales',
            'locations.orderBtn':     'Ordenar',
            'locations.detailsBtn':   'Detalles',
            'locations.directions':   'Cómo llegar',
            'locations.storeDetails': 'Detalles de Sucursal',
            'locations.hoursBadge':   '15 Sucursales en el Sur de California',
            'locations.hoursOpenDaily': 'Abierto Diario',
            'locations.searchPlaceholder': 'Buscar por ciudad, dirección o código postal...',
            'order.pickup':           'Para Recoger',
            'order.delivery':         'A Domicilio',
            'order.modalKicker':      'TACOS GAVILAN · 15 SUCURSALES',
            'order.modalTitle':       'Ordenar en Línea',
            'order.modalSubtitle':    'Elige Para Recoger o A Domicilio y selecciona tu sucursal.',
            'order.searchPlaceholder': 'Buscar por ciudad, entrecalles o código postal...',
            'order.nearestBtn':       'Sucursal Más Cercana',
            'order.locating':         'Ubicando...',
            'order.orderPickup':      'Ordenar Pickup',
            'order.orderDelivery':    'Ordenar Delivery',
            'order.openUntil':        'Abierto hasta',
            'order.opensAt':          'Abre a las',
            'order.opensTomorrowAt':  'Abre mañana a las',
            'order.noMatches':        'No encontramos sucursales con esa búsqueda.',
            'order.geoUnavailable':   'Ubicación no disponible — elige cualquier sucursal abajo.',

            // Mapa Interactivo
            'map.findMe':          'Ubicarme',
            'map.themeDark':       'Oscuro',
            'map.themeLight':      'Claro',
            'map.themeSatellite':  'Satélite',
            'map.errorTitle':      'Mapa no disponible',
            'map.errorDesc':       'No se pudo cargar el mapa interactivo en este momento. Puedes consultar las direcciones y ordenar en línea de nuestras 15 sucursales a continuación.',
            'map.retry':           'Intentar de nuevo',
            'map.milesFromYou':    'millas de ti',
            'map.popupOrder':      'Ordenar en Línea',
            'map.popupDirections': 'Cómo llegar',

            // Contacto
            'contact.title':               'Contáctanos',
            'contact.subtitle':            '¿Tienes preguntas sobre banquetes, fiesta platters, accesibilidad o derechos de privacidad? Nos encantará atenderte.',
            'contact.name':                'Nombre *',
            'contact.email':               'Correo Electrónico *',
            'contact.phone':               'Teléfono (Opcional)',
            'contact.reason':              'Motivo / Tipo de Solicitud *',
            'contact.reasonGeneral':       'Consulta General',
            'contact.reasonCatering':      'Fiesta / Eventos',
            'contact.reasonFeedback':      'Comentarios de Servicio',
            'contact.reasonEmployment':    'Consulta de Empleo / Vacantes',
            'contact.reasonAccessibility': 'Accesibilidad Web / Asistencia ADA',
            'contact.reasonCcpaKnow':      'Solicitud de Privacidad: Derecho a Conocer / Acceso (CCPA)',
            'contact.reasonCcpaDelete':    'Solicitud de Privacidad: Derecho de Eliminación (CCPA)',
            'contact.reasonCcpaCorrect':   'Solicitud de Privacidad: Derecho de Corrección (CCPA)',
            'contact.reasonCcpaOptOut':    'Solicitud de Privacidad: Exclusión de Venta/Sharing (CCPA)',
            'contact.reasonCcpaAgent':     'Solicitud de Privacidad: Agente Autorizado / Apelación',
            'contact.reasonOther':         'Otra Consulta',
            'contact.store':               'Sucursal Más Cercana (Opcional)',
            'contact.storeSelect':         'Selecciona una sucursal...',
            'contact.message':             'Mensaje *',
            'contact.noticeAtCollection':  '<strong>Aviso en el Momento de la Recopilación de California (Notice at Collection):</strong> Recopilamos el nombre, correo electrónico, teléfono, sucursal y mensaje que usted envía únicamente para responder su consulta o procesar su solicitud de privacidad. No vendemos ni compartimos los envíos de formularios para publicidad. Por favor <strong>no envíe información personal sensible</strong> (como números de Seguro Social, tarjetas de pago, identificaciones oficiales o datos médicos) en este formulario. Consulte nuestro <a href="/privacy/#notice-at-collection" style="color:#FFC72C;text-decoration:underline;">Aviso de Recopilación</a>, <a href="/privacy/" style="color:#FFC72C;text-decoration:underline;">Política de Privacidad</a> y <a href="/privacy-choices/" style="color:#FFC72C;text-decoration:underline;">Sus Opciones de Privacidad</a>.',
            'contact.privacyNotice':       'Al enviar este formulario, aceptas nuestra <a href="/privacy/#notice-at-collection" id="contact-privacy-link">Política de Privacidad y Aviso de Recopilación</a>.',
            'contact.send':                'Enviar Mensaje',
            'contact.sending':             'Enviando...',
            'contact.sent':                '¡Mensaje Enviado!',
            'contact.successMsg':          '¡Gracias! Tu solicitud ha sido recibida por Tacos Gavilan.',
            'contact.errorMsg':            'No se pudo enviar el mensaje. Por favor verifica tus datos o escríbenos a support@tacosgavilan.com.',

            // Detalles de Página de Contacto
            'contact.tag':                 'Ponte en Contacto',
            'contact.lead':                '¿Tienes preguntas sobre nuestro menú, platillos para eventos, experiencia, accesibilidad o derechos de privacidad en California? Contáctanos o envíanos una solicitud.',
            'contact.guestSupport':        'Atención al Cliente y Consultas',
            'contact.corporateOffice':     'Oficina Corporativa',
            'contact.addressLabel':        'Dirección Corporativa',
            'contact.phoneLabel':          'Teléfono',
            'contact.emailLabel':          'Correo Electrónico y Solicitudes de Privacidad',
            'contact.storeOrdersLabel':    'Pedidos por Teléfono y Sucursales',
            'contact.storeOrdersDesc':     'Para realizar pedidos por teléfono o hablar directamente con un restaurante, llama a tu sucursal más cercana.',
            'contact.officeHoursLabel':    'Horario de Soporte Corporativo',
            'contact.officeHoursValue':    'Lunes a Viernes: 8:00 AM – 5:00 PM',
            'contact.restaurantHoursLabel':'Horario de Restaurantes',
            'contact.restaurantHoursValue':'Abierto Diario de 8:00 AM hasta la madrugada (Horarios varían por sucursal)',
            'contact.restaurantHoursDesc': 'Abierto todos los días para comida, cena y madrugada. Los horarios varían por sucursal con servicio de drive-thru en tiendas seleccionadas.',
            'contact.viewAllStores':       'Ver las 15 Sucursales y Teléfonos',
            'contact.sendMessageTitle':    'Envíanos un Mensaje',
            'contact.fieldName':           'Nombre Completo *',
            'contact.fieldEmail':          'Correo Electrónico *',
            'contact.fieldPhone':          'Teléfono (Opcional)',
            'contact.fieldStore':          'Sucursal (Opcional)',
            'contact.fieldType':           'Motivo de Contacto / Solicitud de Privacidad',
            'contact.fieldMessage':        'Mensaje *',
            'contact.fieldMessagePlaceholder': '¿En qué te podemos ayudar?',
            'contact.submitBtn':           'Enviar Mensaje',
            'contact.optCorporate':        'Consulta Corporativa / General',
            'contact.optCatering':         'Banquetes y Charolas para Fiestas',
            'contact.optFeedback':         'Comentarios y Experiencia del Cliente',
            'contact.optMedia':            'Corporativo y Medios',
            'contact.optOther':            'Otro',

            // Blog
            'blog.tag':                    'Historias y Noticias',
            'blog.title':                  'Blog de Tacos Gavilan',
            'blog.lead':                   'Explora nuestras raíces culinarias, recetas auténticas, guías de banquetes e iniciativas comunitarias en el sur de California.',
            'blog.readArticle':            'Leer Artículo →',
            'blog.post1Title': 'El Mejor Champurrado Cerca de Mí',
            'blog.post1Desc': 'En una noche fresca, nada supera la calidez de una taza de auténtico champurrado mexicano. Descubre su historia y dónde encontrar el mejor champurrado en el Sur de California.',
            'blog.post2Title': 'México Celebra con una Taquiza',
            'blog.post2Desc': 'La taquiza es el centro de reuniones, celebraciones, días festivos y convivencia familiar en la tradición mexicana. Conoce cómo la tradición de la taquiza renace en Los Ángeles.',
            'blog.post3Title': 'Historia de Tacos Gavilan',
            'blog.post3Desc': 'Fundado en la esquina de Gage y Main en Los Ángeles en 1992, Tacos Gavilan se ha convertido en un ícono de la comida mexicana rápida y auténtica con 15 sucursales en el Sur de California.',
            'blog.post4Title': 'Primer Concurso Anual de Comer Tacos Celebra el Mes de la Herencia Hispana',
            'blog.post4Desc': 'Tacos Gavilan celebró el Mes de la Herencia Hispana con su primer concurso de comer tacos, reuniendo a la comunidad y apoyando a programas educativos locales.',
            'blog.post5Title': 'Llegó la Charola Fiesta Platter de Acción de Gracias de Tacos Gavilan',
            'blog.post5Desc': 'Celebra este Día de Acción de Gracias con una auténtica taquiza mexicana. Nuestras charolas Fiesta Platter ofrecen porciones generosas listas para tu reunión familiar.',
            'blog.post6Title': 'Los 5 Mejores Platillos Mexicanos para Probar en Azusa, CA',
            'blog.post6Desc': '¿Buscas auténtica comida mexicana en Azusa? Desde tacos recién picados hasta sopes artesanales y mulitas, descubre las 5 especialidades que debes probar.',
            'blog.post7Title': 'Descubriendo los Mejores Tacos en Los Ángeles',
            'blog.post7Desc': 'Los Ángeles es la capital del taco en Estados Unidos. Explora cómo Tacos Gavilan mantiene vivas las recetas familiares y el sabor tradicional en cada bocado.',
            'blog.read4Min': '4 min de lectura',
            'blog.read5Min': '5 min de lectura',

            'blog.catTraditions':          'Tradiciones Culinarias',
            'blog.catCatering':            'Cultura y Banquetes',
            'blog.catStory':               'Nuestra Historia',
            'blog.catCommunity':           'Comunidad',
            'blog.catHoliday': 'Banquetes de Temporada',
            'blog.catLocal': 'Guías Locales',
            'blog.catGivingBack': 'Comunidad y Apoyo Local',
            'blog.catReviews': 'Reseñas Culinarias',
            'blog.read3Min': '3 min de lectura',

            'blog.minRead':                'min de lectura',

            // Pie de Página
            'footer.desc':               'Auténtica comida mexicana sirviendo al Sur de California desde 1992. De nuestra familia a la tuya — Ya está.',
            'footer.quickLinks':         'Enlaces Rápidos',
            'footer.resourcesHeading':   'Recursos y Archivo',
            'footer.fiestaPlatters':     'Charolas para Fiestas',
            'footer.brochurePdf':        'Folleto de Charolas (PDF)',
            'footer.fullMenu':           'Página de Menú Completo',
            'footer.allLocations':       'Nuestras 15 Sucursales',
            'footer.blog':               'Blog Oficial Gavilan',
            'footer.hoursHeading':       'HORARIO',
            'footer.hoursText':          'Los horarios varían por sucursal — consulta tu restaurante más cercano',
            'footer.contactHeading':     'CONTACTO',
            'footer.privacy':            'Política de Privacidad',
            'footer.noticeAtCollection': 'Aviso de Recopilación',
            'footer.terms':              'Términos de Uso',
            'footer.accessibility':      'Accesibilidad',
            'footer.cookieSettings':     'Opciones de Privacidad',
            'footer.dns':                'Sus Opciones de Privacidad (No Vender ni Compartir)',
            'footer.aboutText':          'Auténtica comida mexicana preparada con recetas de familia desde 1992. 15 sucursales en el Sur de California.',
            'footer.hours':              'Contacto y Soporte',
            'footer.legal':              'Legal y Privacidad',
            'footer.navigation':         'Navegación',
            'footer.privacyChoices':     'Sus Opciones de Privacidad',
            'footer.storePhoneDesc':     '15 Sucursales en el Sur de California',
            'footer.findStore':          'Encuentra tu Sucursal →',
            'footer.copyright':          '© 2026 Tacos Gavilan. Todos los derechos reservados.',

            // Cookies
            'cookie.title':      'Aviso de Privacidad y Opciones de Cookies de California (CCPA/CPRA)',
            'cookie.message':    'Utilizamos almacenamiento esencial para operar este sitio. Las etiquetas no esenciales de analítica y publicidad (Google Tag Manager, Meta Pixel, TikTok Pixel) permanecen bloqueadas salvo que otorgue su consentimiento. Bajo la ley de California (CCPA/CPRA), puede optar por no vender ni compartir su información personal en cualquier momento.',
            'cookie.noticeLink': 'Leer Aviso de Recopilación',
            'cookie.accept':     'Aceptar Todas',
            'cookie.decline':    'Solo Esenciales',
            'cookie.dns':        'No Vender ni Compartir',
            'cookie.prefs':      'Preferencias',

            // Modales Legales
            'privacy.title':        'Política de Privacidad y Aviso de Recopilación de California (CCPA/CPRA)',
            'privacy.intro':        'Fecha de Entrada en Vigor: 16 de octubre de 2026 · Última Actualización: 16 de octubre de 2026 · Versión: 2.1. Tacos Gavilan explica aquí qué información recopila este sitio web, cómo se protege y cómo los residentes de California pueden ejercer sus derechos CCPA/CPRA. Consulte la política completa y la Tabla de Retención en /privacy/.',
            'privacy.h1':           '1. Información que Recopilamos y Datos de Ubicación',
            'privacy.p1':           'Nuestra infraestructura de alojamiento y base de datos (Vercel, Supabase) procesa datos técnicos de solicitudes (dirección IP, navegador User-Agent, fecha/hora, preferencias de idioma/accesibilidad y—únicamente con consentimiento de Analítica—telemetría anónima de sesión propia). Si utiliza el botón opcional "Cerca de Mí" en las sucursales, su navegador calcula la distancia hacia nuestras 15 sucursales localmente sin transmitir ni almacenar coordenadas GPS en nuestros servidores. Los pedidos de comida y pagos en línea se procesan en order.online (operado por DoorDash, Inc., integrado con Toast POS); nunca recopilamos números de tarjetas de pago en este sitio.',
            'privacy.formFieldsH':  '2. Contacto, Banquetes, Empleo y Solicitudes de Privacidad (Notice at Collection)',
            'privacy.formFieldsP':  'Al enviar nuestro formulario, recopilamos su nombre, correo electrónico, teléfono opcional, sucursal seleccionada, motivo/tipo de solicitud y mensaje únicamente para responder su consulta o procesar su solicitud CCPA. No operamos un boletín automatizado de marketing ni un portal de carga de currículums en este sitio. Por favor no envíe información personal sensible (Seguro Social, tarjetas de pago, datos médicos). Consulte /privacy/#notice-at-collection.',
            'privacy.retentionH':   '3. Retención de Datos, Salvaguardas de Seguridad y Notificación de Incidentes',
            'privacy.retentionP':   'Los registros de solicitudes de privacidad CCPA se conservan durante al menos 24 meses conforme a 11 CCR § 7101(a); las consultas generales se conservan únicamente por el tiempo razonablemente necesario para atender y resolver su solicitud, salvo solicitud de eliminación anticipada (consulte /privacy/#data-table). Utilizamos salvaguardas administrativas, técnicas y organizativas razonables apropiadas para la información procesada, e investigaremos y notificaremos incidentes de seguridad conforme a la ley aplicable.',
            'privacy.h2':           '4. Cookies, Bloqueo Previo al Consentimiento y Global Privacy Control (GPC)',
            'privacy.p2':           'Tacos Gavilan no vende información personal a cambio de dinero. Las etiquetas no esenciales de analítica y publicidad (Google Tag Manager GTM-WW2N58Z, Meta Pixel, TikTok Pixel) están bloqueadas por defecto hasta que usted otorgue su consentimiento, y se desactivan automáticamente cuando se detecta una señal Global Privacy Control (navigator.globalPrivacyControl === true) o exclusión voluntaria.',
            'privacy.rightsH':      '5. Sus Derechos de Privacidad en California (CCPA / CPRA)',
            'privacy.rightsP':      'Los residentes de California tienen Derecho a Conocer/Acceder, Eliminar, Corregir, Optar por No Vender ni Compartir, Limitar Información Sensible y No Discriminación, incluso mediante Agente Autorizado. Envíe solicitudes mediante nuestro Formulario de Contacto (recibiendo un ID de Confirmación y marca de tiempo) o al correo support@tacosgavilan.com.',

            'terms.title': 'Términos de Uso y Avisos de Pedidos',
            'terms.intro': 'Fecha de Entrada en Vigor: 16 de octubre de 2026 · Última Actualización: 16 de octubre de 2026 · Versión: 2.1. Al acceder o utilizar https://tacosgavilan.com, operado por Tacos Gavilan en nuestras 15 sucursales del sur de California, usted acepta estos Términos de Uso. Consulte los Términos de Uso completos en /terms/.',
            'terms.h1':    '1. Pedidos en Línea (order.online / DoorDash y Toast POS), Precios y Reembolsos',
            'terms.p1':    'Los enlaces de pedidos en línea dirigen a order.online (operado por DoorDash, Inc.) integrado con nuestro sistema Toast POS. El procesamiento del pago y el despacho de entrega son gestionados por DoorDash/Toast; la preparación de alimentos la realiza la sucursal de Tacos Gavilan seleccionada. Los precios, paquetes Fiesta Platter y disponibilidad pueden variar por sucursal y entre restaurante y plataformas de entrega. Cuando una sucursal está cerrada, los pedidos se deshabilitan para esa tienda. Para problemas con pedidos o reembolsos, comuníquese por teléfono con el restaurante correspondiente o mediante /contact/.',
            'terms.h2':    '2. Aviso sobre Alérgenos Alimentarios y Contacto Cruzado en Cocina Compartida',
            'terms.p2':    'Los platillos e ingredientes pueden cambiar sin previo aviso. Los alimentos se preparan en cocinas comerciales compartidas que manejan trigo/gluten, leche/lácteos, huevo, soya, ajonjolí y carnes. Debido al uso de equipos y superficies compartidas, Tacos Gavilan no puede garantizar que ningún platillo esté 100% libre de alérgenos. Los clientes con alergias severas deben consultar al restaurante antes de ordenar.',
            'terms.h3':    '3. Propiedad Intelectual, Exención de Garantías y Ley Aplicable',
            'terms.p3':    'Todos los contenidos y marcas ("Tacos Gavilan", "Ya está.") son propiedad de Tacos Gavilan. El sitio se proporciona "TAL CUAL" ("AS IS") y "SEGÚN DISPONIBILIDAD" en la máxima medida permitida por la ley. Las limitaciones de responsabilidad, indemnización y ley aplicable de California se detallan en nuestra página completa de Términos de Uso (/terms/).',

            'accessibility.title':        'Declaración de Accesibilidad Web (California y ADA)',
            'accessibility.intro':        'Fecha de Entrada en Vigor: 16 de octubre de 2026 · Última Actualización y Auditoría: 21 de noviembre de 2026 · Versión: 3.0 · Operador: Tacos Gavilan. Conforme al Título III del ADA (42 U.S.C. § 12182), la Ley de Derechos Civiles Unruh de California (Cal. Civ. Code § 51) y la Ley de Personas con Discapacidad (§§ 54–54.1), Tacos Gavilan trabaja continuamente hacia WCAG 2.1 Nivel AA y WCAG 2.2 Nivel AA.',
            'accessibility.h1':           'HTML5/ARIA Nativo, Pruebas Híbridas y Voz Neuronal IA Kore (Alt + A)',
            'accessibility.p1':           'Implementamos regiones HTML5 semánticas, trampas de foco por teclado y tarjetas HTML estáticas probadas con axe-core, Lighthouse, NVDA, VoiceOver y TalkBack, complementadas por nuestra barra opcional (Alt + A) con lector bilingüe por Voz Neuronal Femenina IA Kore, 6 Perfiles Inteligentes y Máscara de Lectura. Plataformas externas (order.online / DoorDash, Toast POS, Uber Eats, Grubhub, Postmates, Google Maps) son operadas por terceros.',
            'accessibility.lastUpdatedH': '15 Sucursales Físicas, Drive-Thru, Animales de Servicio y Teléfono / 711',
            'accessibility.lastUpdatedP': 'Nuestras 15 sucursales en el sur de California dan la bienvenida a animales de servicio entrenados (Cal. Civ. Code § 54.1), mantienen instalaciones accesibles ADA y ofrecen asistencia telefónica en nuestras 6 ubicaciones con Drive-Thru (incluyendo Los Ángeles (Central y Washington)). Para atención telefónica en horario de tienda, llame al <a href="tel:+14247855535" style="color:#FFC72C;text-decoration:underline;">(424) 785-5535</a>, <a href="tel:+12137426677" style="color:#FFC72C;text-decoration:underline;">(213) 742-6677</a>, a <a href="/locations/" style="color:#FFC72C;text-decoration:underline;">cualquiera de las 15 sucursales</a> o marque al <a href="tel:711" style="color:#FFC72C;text-decoration:underline;">711</a> (California Relay Service).',
            'accessibility.h2':           'Reporte de Barreras 24/7 y Respuesta en 1 a 2 Días Hábiles',
            'accessibility.p2':           'Escriba 24/7 a <a href="mailto:support@tacosgavilan.com?subject=Asistencia%20de%20Accesibilidad%20Web" style="color:#FFC72C;text-decoration:underline;">support@tacosgavilan.com</a> o envíe nuestro <a href="/contact/?reason=accessibility" style="color:#FFC72C;text-decoration:underline;">Formulario de Accesibilidad (/contact/?reason=accessibility)</a> bajo "Accesibilidad Web / Asistencia ADA" (respuesta en 1 a 2 días hábiles). Correo postal: Tacos Gavilan — Accesibilidad y Atención al Cliente, 5182 Malabar Street, Vernon, CA 90058.'
        }
    };

    const applyTranslations = () => {
        // 1. Central dictionary data-i18n elements
        const elements = document.querySelectorAll('[data-i18n]');
        elements.forEach(el => {
            const key = el.getAttribute('data-i18n');
            const translation = translations[currentLang]?.[key];
            if (translation === undefined) return;

            const hasChildren = el.children.length > 0;
            if (translation.includes('<') && translation.includes('>')) {
                el.innerHTML = translation;
            } else if (!hasChildren) {
                el.textContent = translation;
            } else {
                const targetSpan = el.querySelector('span:not([aria-hidden="true"])') || el.querySelector('span');
                if (targetSpan) {
                    targetSpan.textContent = translation;
                } else if (!el.querySelector('svg, img, canvas')) {
                    el.textContent = translation;
                } else {
                    for (let i = 0; i < el.childNodes.length; i++) {
                        if (el.childNodes[i].nodeType === Node.TEXT_NODE && el.childNodes[i].nodeValue.trim().length > 0) {
                            el.childNodes[i].nodeValue = ' ' + translation.trim() + ' ';
                            break;
                        }
                    }
                }
            }
        });

        // 2. Inline data-en and data-es elements
        document.querySelectorAll('[data-en][data-es]').forEach(el => {
            const val = currentLang === 'es' ? el.getAttribute('data-es') : el.getAttribute('data-en');
            if (val) {
                if (val.includes('<') && val.includes('>')) {
                    el.innerHTML = val;
                } else {
                    el.textContent = val;
                }
            }
        });

        // 3. Translated placeholders
        document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
            const key = el.getAttribute('data-i18n-placeholder');
            const val = translations[currentLang]?.[key];
            if (val) el.placeholder = val;
        });
        document.querySelectorAll('[data-en-placeholder][data-es-placeholder]').forEach(el => {
            const val = currentLang === 'es' ? el.getAttribute('data-es-placeholder') : el.getAttribute('data-en-placeholder');
            if (val) el.placeholder = val;
        });

        // 4. Translated aria labels
        document.querySelectorAll('[data-i18n-aria]').forEach(el => {
            const key = el.getAttribute('data-i18n-aria');
            const val = translations[currentLang]?.[key];
            if (val) el.setAttribute('aria-label', val);
        });
        document.querySelectorAll('[data-en-aria][data-es-aria]').forEach(el => {
            const val = currentLang === 'es' ? el.getAttribute('data-es-aria') : el.getAttribute('data-en-aria');
            if (val) el.setAttribute('aria-label', val);
        });

        document.documentElement.lang = currentLang;
        safeStorage.setItem('tacosgavilan_lang', currentLang);

        const langToggleBtn = document.getElementById('lang-toggle');
        if (langToggleBtn) {
            langToggleBtn.textContent = currentLang === 'en' ? 'ES' : 'EN';
            langToggleBtn.setAttribute('aria-label', currentLang === 'en' ? 'Switch language to Spanish' : 'Cambiar idioma a Inglés');
        }

        // Live update active map popup if open
        if (window._gavilanInfoWindow && window._activeGavilanMarker) {
            const loc = window._activeGavilanMarker._gavilanData;
            if (loc && typeof buildPopupContent === 'function') {
                window._gavilanInfoWindow.setContent(buildPopupContent(loc, loc._lastDistance || null));
            }
        }

        // Live update fallback card if currently visible
        if (document.querySelector('.map-fallback-card') && typeof renderMapFallback === 'function') {
            renderMapFallback();
        }

        // Live sync branded order controls, live Open/Closed badges, and Order Online modal
        if (typeof syncOrderExperienceUI === 'function') {
            syncOrderExperienceUI();
        }

        // Live update holiday banner & per-store holiday schedule rows
        if (window.__tgHolidayEngine && typeof window.__tgHolidayEngine.syncUI === 'function') {
            window.__tgHolidayEngine.syncUI();
        }
    };

    const langToggleBtn = document.getElementById('lang-toggle');
    if (langToggleBtn) {
        langToggleBtn.addEventListener('click', () => {
            currentLang = currentLang === 'en' ? 'es' : 'en';
            applyTranslations();
        });
    }

    applyTranslations();

    /* ==========================================================
       12. INTERACTIVE GOOGLE MAPS STORE LOCATOR
       With Safe Fallback Card, Controlled Retry & Live Bilingual Popups
       ========================================================== */
    const mapOverlay = document.getElementById('map-modal-overlay');
    const mapOpenBtn = document.getElementById('open-map-btn');
    const mapCloseBtn = document.getElementById('map-modal-close');

    let mapInitialized = false;
    let googleMapsLoadPromise = null;
    let mapTilesTimer = null;
    const GOOGLE_MAPS_SCRIPT_ID = 'tacos-gavilan-google-maps';
    const GOOGLE_MAPS_BROWSER_KEY = 'AIzaSyCdu1R10kWbD-FaSMh4MMyxgqmhEG8xVko';

    const loadGoogleMapsApi = () => {
        if (window.google && window.google.maps) return Promise.resolve();
        if (googleMapsLoadPromise) return googleMapsLoadPromise;

        googleMapsLoadPromise = new Promise((resolve, reject) => {
            const existing = document.getElementById(GOOGLE_MAPS_SCRIPT_ID);
            const script = existing || document.createElement('script');

            const cleanup = () => {
                script.removeEventListener('load', onLoad);
                script.removeEventListener('error', onError);
            };
            const onLoad = () => {
                cleanup();
                if (window.google && window.google.maps) resolve();
                else reject(new Error('Google Maps loaded without the Maps API namespace.'));
            };
            const onError = () => {
                cleanup();
                googleMapsLoadPromise = null;
                reject(new Error('Google Maps script failed to load.'));
            };

            script.addEventListener('load', onLoad, { once: true });
            script.addEventListener('error', onError, { once: true });
            if (!existing) {
                script.id = GOOGLE_MAPS_SCRIPT_ID;
                script.async = true;
                script.defer = true;
                script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(GOOGLE_MAPS_BROWSER_KEY)}`;
                document.head.appendChild(script);
            }
        });

        return googleMapsLoadPromise;
    };

    const gavilanLocations = [
            {
                id: '8685e942-3f07-403a-afb6-faec697cd2cb',
                code: 'LACENTRAL',
                slug: 'la-central',
                city: 'Los Angeles',
                crossStreets: 'Central & Washington',
                name: 'Los Angeles Central & Washington',
                address: '1900 S. Central Ave, Los Angeles, CA 90011',
                phone: '(213) 742-6677',
                lat: 34.023884,
                lng: -118.250561,
                order: 'https://order.online/store/tacos-gavilan-los-angeles-260847'
            },
            {
                id: '80a1ec95-bc73-402e-8884-e5abbe9343e6',
                code: 'LYNWOOD',
                slug: 'lynwood',
                city: 'Lynwood',
                crossStreets: 'Imperial & Long Beach',
                name: 'Lynwood Imperial & Long Beach',
                address: '3220 E. Imperial Hwy, Lynwood, CA 90262',
                phone: '(424) 785-5535',
                lat: 33.930001,
                lng: -118.21232,
                order: 'https://order.online/store/tacos-gavilan-lynwood-727877'
            },
            {
                id: '475bc112-187d-4b9c-884d-1f6a041698ce',
                code: 'LABROADWY',
                slug: 'la-broadway',
                city: 'Los Angeles',
                crossStreets: 'Vernon & Broadway',
                name: 'Los Angeles Vernon & Broadway',
                address: '4380 S. Broadway, Los Angeles, CA 90037',
                phone: '(323) 233-2302',
                lat: 34.004005,
                lng: -118.278106,
                order: 'https://order.online/store/tacos-gavilan-los-angeles-260769'
            },
            {
                id: '42ed15a6-106b-466a-9076-1e8f72451f6b',
                code: 'NORWALK',
                slug: 'norwalk',
                city: 'Norwalk',
                crossStreets: 'Rosecrans & Studebaker',
                name: 'Norwalk Rosecrans & Studebaker',
                address: '10968 Rosecrans Ave, Norwalk, CA 90650',
                phone: '(562) 651-0045',
                lat: 33.90181,
                lng: -118.100403,
                order: 'https://order.online/store/tacos-gavilan-norwalk-1327857'
            },
            {
                id: '9625621e-1b5e-48d7-87ae-7094fab5a4fd',
                code: 'SLAUSON',
                slug: 'slauson',
                city: 'Los Angeles',
                crossStreets: 'Slauson & Broadway',
                name: 'Los Angeles Slauson & Broadway',
                address: '5833 S. Broadway, Los Angeles, CA 90003',
                phone: '(323) 615-0084',
                lat: 33.98894,
                lng: -118.278609,
                order: 'https://order.online/store/tacos-gavilan-slauson-broadway-23989119'
            },
            {
                id: '5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02',
                code: 'WCOVINA',
                slug: 'west-covina',
                city: 'West Covina',
                crossStreets: '10 FWY & Azusa',
                name: 'West Covina 10 FWY & Azusa',
                address: '101 S. Azusa Ave, West Covina, CA 91791',
                phone: '(626) 917-2662',
                lat: 34.070966,
                lng: -117.90815,
                order: 'https://order.online/store/tacos-gavilan-west-covina-725035'
            },
            {
                id: 'acf15327-54c8-4da4-8d0d-3ac0544dc422',
                code: 'RIALTO',
                slug: 'rialto',
                city: 'Rialto',
                crossStreets: 'Baseline & Riverside',
                name: 'Rialto Baseline & Riverside',
                address: '115 E. Baseline Rd, Rialto, CA 92376',
                phone: '(909) 562-0430',
                lat: 34.1211,
                lng: -117.370048,
                order: 'https://order.online/store/tacos-gavilan-rialto-841931'
            },
            {
                id: '95866cfc-eeb8-4af9-9586-f78931e1ea04',
                code: 'SOUTHGATE',
                slug: 'south-gate',
                city: 'South Gate',
                crossStreets: 'Firestone & Garfield',
                name: 'South Gate Firestone & Garfield',
                address: '5800 Firestone Blvd, South Gate, CA 90280',
                phone: '(562) 806-1200',
                lat: 33.948795,
                lng: -118.164767,
                order: 'https://order.online/store/tacos-gavilan-south-gate-846517'
            },
            {
                id: 'b7f63b01-f089-4ad7-a346-afdb1803dc1a',
                code: 'DOWNEY',
                slug: 'downey',
                city: 'Downey',
                crossStreets: 'Florence & Paramount',
                name: 'Downey Florence & Paramount',
                address: '7947 E. Florence Ave, Downey, CA 90240',
                phone: '(562) 927-7486',
                lat: 33.953703,
                lng: -118.130299,
                order: 'https://order.online/store/tacos-gavilan-downey-302620'
            },
            {
                id: '5fbb58f5-283c-4ea4-9415-04100ee6978b',
                code: 'HOLLYWOOD',
                slug: 'hollywood',
                city: 'Hollywood',
                crossStreets: 'Sunset & La Brea',
                name: 'Hollywood Sunset & La Brea',
                address: '7070 Sunset Blvd, Los Angeles, CA 90028',
                phone: '(323) 963-7993',
                lat: 34.097757,
                lng: -118.34389,
                order: 'https://order.online/store/tacos-gavilan-los-angeles-551916'
            },
            {
                id: '3c2d8251-c43c-43b8-8306-387e0a4ed7c2',
                code: 'SANTAANA',
                slug: 'santa-ana',
                city: 'Santa Ana',
                crossStreets: '17th & Grand',
                name: 'Santa Ana 17th & Grand',
                address: '1258 E. 17th St, Santa Ana, CA 92701',
                phone: '(714) 480-0713',
                lat: 33.759621,
                lng: -117.852252,
                order: 'https://order.online/store/tacos-gavilan-santa-ana-724574'
            },
            {
                id: '47256ade-2cd4-4073-9632-84567ad9e2c8',
                code: 'HPARK',
                slug: 'huntington-park',
                city: 'Huntington Park',
                crossStreets: 'Florence & Santa Fe',
                name: 'Huntington Park Florence & Santa Fe',
                address: '2425 E. Florence Ave, Huntington Park, CA 90255',
                phone: '(323) 581-7309',
                lat: 33.975055,
                lng: -118.229235,
                order: 'https://order.online/store/tacos-gavilan-huntington-park-260849'
            },
            {
                id: '3a803939-eb13-4def-a1a4-462df8e90623',
                code: 'LAPUENTE',
                slug: 'la-puente',
                city: 'La Puente',
                crossStreets: '605 FWY & Valley',
                name: 'La Puente 605 FWY & Valley',
                address: '13009 Valley Blvd, La Puente, CA 91746',
                phone: '(626) 336-3000',
                lat: 34.053251,
                lng: -118.001777,
                order: 'https://order.online/store/tacos-gavilan-la-puente-963464'
            },
            {
                id: 'e0345b1f-d6d6-40b2-bd06-5f9f4fd944e8',
                code: 'AZUSA',
                slug: 'azusa',
                city: 'Azusa',
                crossStreets: 'Azusa & Arrow',
                name: 'Azusa Azusa & Arrow',
                address: '887 S. Azusa Ave, Azusa, CA 91702',
                phone: '(626) 969-1011',
                lat: 34.107074,
                lng: -117.908194,
                order: 'https://order.online/store/tacos-gavilan-azusa-718169'
            },
            {
                id: 'a83901db-2431-4283-834e-9502a2ba4b3b',
                code: 'BELL',
                slug: 'bell',
                city: 'Bell',
                crossStreets: 'Florence & Atlantic',
                name: 'Bell Florence & Atlantic',
                address: '4406 E Florence Ave, Bell, CA 90201',
                phone: '(323) 771-1722',
                lat: 33.970395,
                lng: -118.188871,
                order: 'https://order.online/store/tacos-gavilan-bell-260912'
            }
    ];

    /* ==========================================================
       12a. CANONICAL ORDERING ENGINE (URLs, LA CROSS-STREETS, LIVE HOURS & FULFILLMENT)
       ========================================================== */
    const ORDER_MODE_STORAGE_KEY = 'tacosgavilan_order_mode';
    const savedOrderMode = safeStorage.getItem(ORDER_MODE_STORAGE_KEY);
    let currentOrderMode = (savedOrderMode === 'delivery' || savedOrderMode === 'pickup') ? savedOrderMode : 'pickup';
    let userSortedByDistance = false;
    let lastUserCoords = null;

    const STORE_CUSTOMER_NAMES_MAP = {
        'la-central':      { cityEn: 'Los Angeles',     cityEs: 'Los Ángeles',     crossEn: 'Central & Washington',    crossEs: 'Central y Washington',    isLA: true },
        'lynwood':         { cityEn: 'Lynwood',         cityEs: 'Lynwood',         crossEn: 'Imperial & Long Beach',   crossEs: 'Imperial y Long Beach',   isLA: false },
        'la-broadway':     { cityEn: 'Los Angeles',     cityEs: 'Los Ángeles',     crossEn: 'Vernon & Broadway',       crossEs: 'Vernon y Broadway',       isLA: true },
        'norwalk':         { cityEn: 'Norwalk',         cityEs: 'Norwalk',         crossEn: 'Rosecrans & Studebaker',  crossEs: 'Rosecrans y Studebaker',  isLA: false },
        'slauson':         { cityEn: 'Los Angeles',     cityEs: 'Los Ángeles',     crossEn: 'Slauson & Broadway',      crossEs: 'Slauson y Broadway',      isLA: true },
        'west-covina':     { cityEn: 'West Covina',     cityEs: 'West Covina',     crossEn: '10 FWY & Azusa',          crossEs: '10 Freeway y Azusa',      isLA: false },
        'rialto':          { cityEn: 'Rialto',          cityEs: 'Rialto',          crossEn: 'Baseline & Riverside',    crossEs: 'Baseline y Riverside',    isLA: false },
        'south-gate':      { cityEn: 'South Gate',      cityEs: 'South Gate',      crossEn: 'Firestone & Garfield',    crossEs: 'Firestone y Garfield',    isLA: false },
        'downey':          { cityEn: 'Downey',          cityEs: 'Downey',          crossEn: 'Florence & Paramount',    crossEs: 'Florence y Paramount',    isLA: false },
        'hollywood':       { cityEn: 'Hollywood',       cityEs: 'Hollywood',       crossEn: 'Sunset & La Brea',        crossEs: 'Sunset y La Brea',        isLA: false },
        'santa-ana':       { cityEn: 'Santa Ana',       cityEs: 'Santa Ana',       crossEn: '17th & Grand',            crossEs: '17th y Grand',            isLA: false },
        'huntington-park': { cityEn: 'Huntington Park', cityEs: 'Huntington Park', crossEn: 'Florence & Santa Fe',     crossEs: 'Florence y Santa Fe',     isLA: false },
        'la-puente':       { cityEn: 'La Puente',       cityEs: 'La Puente',       crossEn: '605 FWY & Valley',        crossEs: '605 Freeway y Valley',    isLA: false },
        'azusa':           { cityEn: 'Azusa',           cityEs: 'Azusa',           crossEn: 'Azusa & Arrow',           crossEs: 'Azusa y Arrow',           isLA: false },
        'bell':            { cityEn: 'Bell',            cityEs: 'Bell',            crossEn: 'Florence & Atlantic',     crossEs: 'Florence y Atlantic',     isLA: false }
    };

    // Weekly hours (0=Sun .. 6=Sat) in America/Los_Angeles; closeHour > 24 = next-day AM closing
    const STORE_WEEKLY_SCHEDULES = {
        'la-central':      { 0:[8,26], 1:[8,26], 2:[8,26], 3:[8,26], 4:[8,27], 5:[8,28], 6:[8,28] },
        'lynwood':         { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,26],5:[10,27],6:[10,27] },
        'la-broadway':     { 0:[8,26], 1:[8,25], 2:[8,25], 3:[8,25], 4:[8,26], 5:[8,28], 6:[8,28] },
        'norwalk':         { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,25],5:[10,27],6:[10,27] },
        'slauson':         { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,25],5:[10,27],6:[10,27] },
        'west-covina':     { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,25],5:[10,27],6:[10,27] },
        'rialto':          { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] },
        'south-gate':      { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,27],6:[10,27] },
        'downey':          { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,25],5:[10,27],6:[10,27] },
        'hollywood':       { 0:[9,24], 1:[9,24], 2:[9,24], 3:[9,24], 4:[9,24], 5:[9,27], 6:[9,27] },
        'santa-ana':       { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] },
        'huntington-park': { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,25],5:[10,27],6:[10,27] },
        'la-puente':       { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] },
        'azusa':           { 0:[10,23],1:[10,23],2:[10,23],3:[10,23],4:[10,23],5:[10,24],6:[10,24] },
        'bell':            { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] }
    };

    const haversineMiles = (lat1, lon1, lat2, lon2) => {
        const R = 3958.8;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };

    const buildStorefrontOrderUrl = (baseUrl, mode = currentOrderMode) => {
        const raw = String(baseUrl || '').split('?')[0].replace(/\/+$/, '');
        if (!raw) return 'https://order.online/business/-137616';
        const param = mode === 'delivery' ? 'delivery=true' : 'pickup=true';
        return raw + '/?hideModal=true&' + param;
    };

    const getLocalizedStoreParts = (locOrSlug, lang = currentLang) => {
        const slug = typeof locOrSlug === 'string' ? locOrSlug : (locOrSlug && locOrSlug.slug);
        const isEs = lang === 'es';
        const mapped = (slug && Object.prototype.hasOwnProperty.call(STORE_CUSTOMER_NAMES_MAP, slug))
            ? STORE_CUSTOMER_NAMES_MAP[slug]
            : null;
        if (mapped) {
            const city = isEs ? mapped.cityEs : mapped.cityEn;
            const cross = isEs ? mapped.crossEs : mapped.crossEn;
            const full = mapped.isLA ? (city + ' (' + cross + ')') : (city + ' · ' + cross);
            return { city, cross, full, isLA: mapped.isLA };
        }
        const city = (locOrSlug && (locOrSlug.city || locOrSlug.name)) || '';
        const cross = (locOrSlug && locOrSlug.crossStreets) || '';
        return { city, cross, full: cross ? (city + ' (' + cross + ')') : city, isLA: false };
    };

    const formatHour12 = (hour24) => {
        const h = ((hour24 % 24) + 24) % 24;
        if (h === 0) return '12:00 AM';
        if (h === 12) return '12:00 PM';
        if (h < 12) return h + ':00 AM';
        return (h - 12) + ':00 PM';
    };

    // Multi-year 7 Official Tacos Gavilan Store Holidays (exact parity with lib/holidays.ts)
    const getOfficialHolidayRuleForDate = (dateStr) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
        const year = Number(dateStr.slice(0, 4));
        if (!Number.isInteger(year) || year < 2020 || year > 2100) return null;
        // Meeus/Jones/Butcher Gregorian Easter -> Good Friday (-2 days)
        const a = year % 19;
        const b = Math.floor(year / 100);
        const c = year % 100;
        const d = Math.floor(b / 4);
        const e = b % 4;
        const f = Math.floor((b + 8) / 25);
        const g = Math.floor((b - f + 1) / 3);
        const h = (19 * a + b - d - g + 15) % 30;
        const i = Math.floor(c / 4);
        const k = c % 4;
        const l = (32 + 2 * e + 2 * i - h - k) % 7;
        const m = Math.floor((a + 11 * h + 22 * l) / 451);
        const easterMonth = Math.floor((h + l - 7 * m + 114) / 31);
        const easterDay = ((h + l - 7 * m + 114) % 31) + 1;
        const gfUtc = new Date(Date.UTC(year, easterMonth - 1, easterDay - 2, 12, 0, 0));
        const goodFriday = gfUtc.toISOString().slice(0, 10);
        // 4th Thursday of November (Thanksgiving) + Day After (Black Friday)
        const nov1Dow = new Date(Date.UTC(year, 10, 1, 12, 0, 0)).getUTCDay();
        const fourthThuDay = 1 + ((4 - nov1Dow + 7) % 7) + 21;
        const thanksgiving = new Date(Date.UTC(year, 10, fourthThuDay, 12, 0, 0)).toISOString().slice(0, 10);
        const blackFriday = new Date(Date.UTC(year, 10, fourthThuDay + 1, 12, 0, 0)).toISOString().slice(0, 10);

        if (dateStr === year + '-01-01') return { key: 'new_years_day', isClosed: false, openHour: 11, closeHour: null, nameEn: "New Year's Day", nameEs: 'Año Nuevo' };
        if (dateStr === goodFriday) return { key: 'good_friday', isClosed: true, openHour: null, closeHour: null, nameEn: 'Good Friday', nameEs: 'Viernes Santo' };
        if (dateStr === thanksgiving) return { key: 'thanksgiving', isClosed: false, openHour: null, closeHour: 16, nameEn: 'Thanksgiving', nameEs: 'Día de Acción de Gracias' };
        if (dateStr === blackFriday) return { key: 'day_after_thanksgiving', isClosed: false, openHour: 11, closeHour: null, nameEn: 'Black Friday', nameEs: 'Horario Especial' };
        if (dateStr === year + '-12-24') return { key: 'christmas_eve', isClosed: false, openHour: null, closeHour: 16, nameEn: 'Christmas Eve', nameEs: 'Nochebuena' };
        if (dateStr === year + '-12-25') return { key: 'christmas_day', isClosed: true, openHour: null, closeHour: null, nameEn: 'Christmas Day', nameEs: 'Navidad' };
        if (dateStr === year + '-12-31') return { key: 'new_years_eve', isClosed: false, openHour: null, closeHour: 16, nameEn: "New Year's Eve", nameEs: 'Fin de Año' };
        return null;
    };

    const shiftDateStrUTC = (dateStr, deltaDays) => {
        const segs = dateStr.split('-').map(Number);
        return new Date(Date.UTC(segs[0], segs[1] - 1, segs[2] + deltaDays, 12, 0, 0)).toISOString().slice(0, 10);
    };

    const resolveEffectiveDayWindowLA = (regWin, dateStr) => {
        const rule = getOfficialHolidayRuleForDate(dateStr);
        if (!rule) {
            return { isClosedAllDay: false, openHour: regWin[0], closeHour: regWin[1], isEarlyClose: false, isLateOpen: false, rule: null };
        }
        if (rule.isClosed) {
            return { isClosedAllDay: true, openHour: 0, closeHour: 0, isEarlyClose: false, isLateOpen: false, rule };
        }
        const openHour = rule.openHour != null ? rule.openHour : regWin[0];
        const closeHour = rule.closeHour != null ? rule.closeHour : regWin[1];
        return {
            isClosedAllDay: false,
            openHour,
            closeHour,
            isEarlyClose: rule.closeHour != null && closeHour < regWin[1],
            isLateOpen: rule.openHour != null && openHour > regWin[0],
            rule
        };
    };

    const getStoreLiveStatusLA = (slug, lang = currentLang, nowDate = new Date()) => {
        const sched = (slug && Object.prototype.hasOwnProperty.call(STORE_WEEKLY_SCHEDULES, slug))
            ? STORE_WEEKLY_SCHEDULES[slug]
            : null;
        if (!sched) return null;

        const isEs = lang === 'es';
        const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            weekday: 'short',
            hour: 'numeric',
            minute: 'numeric',
            hour12: false
        }).formatToParts(nowDate);

        const yearStr = parts.find(p => p.type === 'year')?.value || '2026';
        const monthStr = parts.find(p => p.type === 'month')?.value || '01';
        const dayStr = parts.find(p => p.type === 'day')?.value || '01';
        const wdStr = parts.find(p => p.type === 'weekday')?.value || 'Mon';
        const rawHour = Number(parts.find(p => p.type === 'hour')?.value ?? '12');
        const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
        const hour = rawHour === 24 ? 0 : rawHour;
        const dayIdx = Object.prototype.hasOwnProperty.call(weekdayMap, wdStr) ? weekdayMap[wdStr] : 1;
        const prevIdx = (dayIdx + 6) % 7;
        const nextIdx = (dayIdx + 1) % 7;
        const nowMins = hour * 60 + minute;

        const todayDateStr = yearStr + '-' + monthStr + '-' + dayStr;
        const prevDateStr = shiftDateStrUTC(todayDateStr, -1);
        const nextDateStr = shiftDateStrUTC(todayDateStr, 1);

        const prevEff = resolveEffectiveDayWindowLA(sched[prevIdx], prevDateStr);
        const todayEff = resolveEffectiveDayWindowLA(sched[dayIdx], todayDateStr);
        const nextEff = resolveEffectiveDayWindowLA(sched[nextIdx], nextDateStr);

        // 1. Previous day's overnight shift (zero spillover if yesterday closed early at 4 PM or was closed all day)
        if (!prevEff.isClosedAllDay && prevEff.closeHour > 24 && nowMins < (prevEff.closeHour - 24) * 60) {
            const closeStr = formatHour12(prevEff.closeHour);
            return {
                isOpen: true,
                label: isEs ? ('Abierto hasta ' + closeStr) : ('Open until ' + closeStr),
                activeHours: formatHour12(prevEff.openHour) + ' – ' + closeStr
            };
        }

        // 2. Closed all day for official holiday (Christmas Day / Good Friday)
        if (todayEff.isClosedAllDay) {
            const hName = isEs ? todayEff.rule.nameEs : todayEff.rule.nameEn;
            return {
                isOpen: false,
                label: isEs ? ('Cerrado por Día Festivo (' + hName + ')') : ('Closed for Holiday (' + hName + ')'),
                activeHours: isEs ? 'Cerrado todo el día' : 'Closed All Day'
            };
        }

        // 3. Open during today's window (regular or holiday-adjusted)
        if (nowMins >= todayEff.openHour * 60 && nowMins < todayEff.closeHour * 60) {
            const closeStr = formatHour12(todayEff.closeHour);
            return {
                isOpen: true,
                label: todayEff.isEarlyClose
                    ? (isEs ? ('Abierto · Cierre temprano ' + closeStr) : ('Open · Closes early ' + closeStr))
                    : (isEs ? ('Abierto hasta ' + closeStr) : ('Open until ' + closeStr)),
                activeHours: formatHour12(todayEff.openHour) + ' – ' + closeStr
            };
        }

        // 4. Closed before today's opening
        if (nowMins < todayEff.openHour * 60) {
            const openStr = formatHour12(todayEff.openHour);
            return {
                isOpen: false,
                label: todayEff.isLateOpen
                    ? (isEs ? ('Horario festivo · Abre a las ' + openStr) : ('Holiday hours · Opens at ' + openStr))
                    : (isEs ? ('Abre a las ' + openStr) : ('Opens at ' + openStr)),
                activeHours: openStr + ' – ' + formatHour12(todayEff.closeHour)
            };
        }

        // 5. Closed after today's closing
        if (nextEff.isClosedAllDay) {
            const nh = isEs ? nextEff.rule.nameEs : nextEff.rule.nameEn;
            return {
                isOpen: false,
                label: todayEff.isEarlyClose
                    ? (isEs ? ('Cerrado · Festivo (' + formatHour12(todayEff.closeHour) + ')') : ('Closed · Holiday (' + formatHour12(todayEff.closeHour) + ')'))
                    : (isEs ? ('Cerrado · Mañana cerrado (' + nh + ')') : ('Closed · Closed tomorrow (' + nh + ')')),
                activeHours: isEs ? ('Cerrado mañana (' + nh + ')') : ('Closed tomorrow (' + nh + ')')
            };
        }

        const nextOpenStr = formatHour12(nextEff.openHour);
        return {
            isOpen: false,
            label: todayEff.isEarlyClose
                ? (isEs ? ('Cerrado · Abre mañana ' + nextOpenStr) : ('Closed · Opens tomorrow ' + nextOpenStr))
                : (isEs ? ('Abre mañana ' + nextOpenStr) : ('Opens tomorrow ' + nextOpenStr)),
            activeHours: nextOpenStr + ' – ' + formatHour12(nextEff.closeHour)
        };
    };
    window.__tgGetStoreLiveStatusLA = getStoreLiveStatusLA;

    const getOrderCtaLabel = (mode = currentOrderMode, lang = currentLang) => {
        const isEs = lang === 'es';
        if (mode === 'delivery') {
            return isEs ? 'Ordenar Delivery' : 'Order Delivery';
        }
        return isEs ? 'Ordenar Pickup' : 'Order Pickup';
    };

    const setOrderFulfillmentMode = (mode) => {
        const next = mode === 'delivery' ? 'delivery' : 'pickup';
        currentOrderMode = next;
        safeStorage.setItem(ORDER_MODE_STORAGE_KEY, next);
        if (typeof syncOrderExperienceUI === 'function') {
            syncOrderExperienceUI();
        }
    };

    const buildPopupContent = (loc, distance) => {
        const isEs = currentLang === 'es';
        const hasDist = (distance !== null && distance !== undefined && !isNaN(distance));
        const isNearest = Boolean(loc && loc._isNearest && hasDist);

        let badgeHtml = '';
        if (isNearest) {
            badgeHtml = `<div class="map-popup-badge map-popup-badge--nearest">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                <span>${isEs ? `MÁS CERCANO · ${distance.toFixed(1)} MI` : `NEAREST · ${distance.toFixed(1)} MI`}</span>
            </div>`;
        } else if (hasDist) {
            badgeHtml = `<div class="map-popup-badge map-popup-badge--distance">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                <span>${distance.toFixed(1)} ${isEs ? 'millas de ti' : 'miles away'}</span>
            </div>`;
        } else {
            badgeHtml = `<div class="map-popup-badge map-popup-badge--brand">
                <span>TACOS GAVILAN</span>
            </div>`;
        }

        const dirUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(loc.address)}`;
        const orderUrl = buildStorefrontOrderUrl(loc.order, currentOrderMode);
        const orderText = getOrderCtaLabel(currentOrderMode, currentLang);
        const liveStatus = getStoreLiveStatusLA(loc.slug, currentLang);
        const statusHtml = liveStatus
            ? `<div style="margin:0.35rem 0 0.45rem;"><span class="tg-live-status-pill ${liveStatus.isOpen ? 'is-open' : 'is-closed'}"><span class="tg-live-status-dot" aria-hidden="true"></span><span>${liveStatus.label}</span></span></div>`
            : '';
        const dirText = isEs ? 'Cómo llegar' : 'Directions';
        const phoneE164 = loc.phone ? `+1${loc.phone.replace(/\D/g, '')}` : '';

        // Pull store schedule rows if available in storeCatalogBySlug
        const catalogMeta = (typeof storeCatalogBySlug !== 'undefined' && loc.slug && Object.prototype.hasOwnProperty.call(storeCatalogBySlug, loc.slug))
            ? storeCatalogBySlug[loc.slug]
            : null;
        let hoursHtml = '';
        if (catalogMeta && Array.isArray(catalogMeta.rows) && catalogMeta.rows.length > 0) {
            const popupHoliday = (window.__tgHolidayEngine && loc.slug)
                ? window.__tgHolidayEngine.getStoreHolidayInfo(loc.slug, currentLang)
                : null;
            const popupHolidayMarkup = popupHoliday ? `
                <div class="map-popup-hour-line is-holiday">
                    <span class="map-popup-hour-day">${popupHoliday.dayLabel}</span>
                    <span class="map-popup-hour-time">${popupHoliday.timeRange}</span>
                </div>
            ` : '';
            const rowsMarkup = popupHolidayMarkup + catalogMeta.rows.map(r => `
                <div class="map-popup-hour-line ${r.highlight ? 'is-weekend' : ''}">
                    <span class="map-popup-hour-day">${isEs ? r.dayEs : r.dayEn}</span>
                    <span class="map-popup-hour-time">${r.time}</span>
                </div>
            `).join('');
            hoursHtml = `
                <div class="map-popup-row map-popup-row--hours">
                    <svg class="map-popup-row-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                    <div class="map-popup-hours-grid">${rowsMarkup}</div>
                </div>
            `;
        }

        const phoneHtml = loc.phone
            ? `<div class="map-popup-row">
                <svg class="map-popup-row-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
                <a href="tel:${phoneE164}" class="map-popup-phone-link">${loc.phone}</a>
               </div>`
            : '';

        const localizedParts = getLocalizedStoreParts(loc, currentLang);
        const titleHtml = localizedParts.cross
            ? `<div class="map-popup-header">
                <div class="map-popup-city">${localizedParts.city}</div>
                <div class="map-popup-cross">${localizedParts.cross}</div>
               </div>`
            : `<div class="map-popup-header"><div class="map-popup-city">${localizedParts.city}</div></div>`;

        return `<div class="map-popup">
            <div class="map-popup-top">
                ${badgeHtml}
            </div>
            ${titleHtml}
            ${statusHtml}
            <div class="map-popup-meta">
                <div class="map-popup-row">
                    <svg class="map-popup-row-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                    <span class="map-popup-address">${loc.address}</span>
                </div>
                ${phoneHtml}
                ${hoursHtml}
            </div>
            <div class="map-popup-actions">
                <a href="${orderUrl}" target="_blank" rel="noopener noreferrer" class="map-popup-btn-order">
                    <span>${orderText}</span>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
                </a>
                <a href="${dirUrl}" target="_blank" rel="noopener noreferrer" class="map-popup-btn-directions">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
                    <span>${dirText}</span>
                </a>
            </div>
        </div>`;
    };

    const renderMapFallback = () => {
        const mapContainer = document.getElementById('gavilan-map');
        if (!mapContainer) return;

        const isEs = currentLang === 'es';
        const title = isEs ? 'Mapa no disponible' : 'Map Unavailable';
        const desc = isEs
            ? 'No se pudo cargar el mapa interactivo en este momento. Puedes consultar las direcciones y ordenar en línea de nuestras 15 sucursales a continuación.'
            : 'We were unable to load the interactive map right now. You can still access direct directions and online ordering for all 15 locations below.';
        const retryText = isEs ? 'Intentar de nuevo' : 'Try Again';
        const dirText = isEs ? 'Cómo llegar' : 'Directions';
        const orderText = getOrderCtaLabel(currentOrderMode, currentLang);

        const itemsHtml = gavilanLocations.map(loc => {
            const dest = encodeURIComponent(loc.address);
            const dirUrl = `https://www.google.com/maps/dir/?api=1&destination=${dest}`;
            const orderUrl = buildStorefrontOrderUrl(loc.order, currentOrderMode);
            const localizedParts = getLocalizedStoreParts(loc, currentLang);
            const liveStatus = getStoreLiveStatusLA(loc.slug, currentLang);
            const statusPill = liveStatus
                ? `<span class="tg-live-status-pill ${liveStatus.isOpen ? 'is-open' : 'is-closed'}" style="margin-top:0.25rem;"><span class="tg-live-status-dot" aria-hidden="true"></span><span>${liveStatus.label}</span></span>`
                : '';
            const headerHtml = localizedParts.cross
                ? `<h4>${localizedParts.city} <span style="color: #FFC72C; font-weight: 700; font-size: 0.88em;">${localizedParts.cross}</span></h4>`
                : `<h4>${localizedParts.city}</h4>`;
            return `
                <div class="map-fallback-item">
                    <div class="map-fallback-item-info">
                        ${headerHtml}
                        <p>${loc.address} · ${loc.phone}</p>
                        ${statusPill}
                    </div>
                    <div class="map-fallback-item-actions">
                        <a href="${dirUrl}" target="_blank" rel="noopener noreferrer" class="map-fallback-btn-dir">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
                            ${dirText}
                        </a>
                        <a href="${orderUrl}" target="_blank" rel="noopener noreferrer" class="map-fallback-btn-order">
                            ${orderText}
                        </a>
                    </div>
                </div>
            `;
        }).join('');

        mapContainer.innerHTML = `
            <div class="map-fallback-card" role="region" aria-label="${title}">
                <svg class="map-fallback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"></circle>
                    <line x1="12" y1="8" x2="12" y2="12"></line>
                    <line x1="12" y1="16" x2="12.01" y2="16"></line>
                </svg>
                <h3 class="map-fallback-title">${title}</h3>
                <p class="map-fallback-desc">${desc}</p>
                <button type="button" class="map-fallback-retry-btn" id="map-retry-btn">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
                    <span>${retryText}</span>
                </button>
                <div class="map-fallback-list">
                    ${itemsHtml}
                </div>
            </div>
        `;

        const retryBtn = document.getElementById('map-retry-btn');
        if (retryBtn) {
            retryBtn.addEventListener('click', () => {
                mapInitialized = false;
                mapContainer.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#FFC72C;font-family:var(--ff-heading);font-weight:700;">${isEs ? 'Cargando mapa...' : 'Loading map...'}</div>`;
                setTimeout(() => {
                    initGavilanGoogleMap();
                }, 300);
            });
        }
    };

    function initGavilanGoogleMap() {
        const mapContainer = document.getElementById('gavilan-map');
        if (!mapContainer) return;

        if (typeof google === 'undefined' || !google.maps) {
            loadGoogleMapsApi()
                .then(tryInitMap)
                .catch((error) => {
                    console.warn('Google Maps is unavailable:', error);
                    mapInitialized = false;
                    renderMapFallback();
                });
            return;
        }

        tryInitMap();

        function tryInitMap() {
            try {
                mapContainer.innerHTML = '';

                const darkMapStyles = [
                    { elementType: "geometry", stylers: [{ color: "#212121" }] },
                    { elementType: "labels.icon", stylers: [{ visibility: "off" }] },
                    { elementType: "labels.text.fill", stylers: [{ color: "#757575" }] },
                    { elementType: "labels.text.stroke", stylers: [{ color: "#212121" }] },
                    { featureType: "administrative", elementType: "geometry", stylers: [{ color: "#757575" }] },
                    { featureType: "administrative.country", elementType: "labels.text.fill", stylers: [{ color: "#9e9e9e" }] },
                    { featureType: "administrative.locality", elementType: "labels.text.fill", stylers: [{ color: "#bdbdbd" }] },
                    { featureType: "poi", elementType: "labels.text.fill", stylers: [{ color: "#757575" }] },
                    { featureType: "poi.park", elementType: "geometry", stylers: [{ color: "#181818" }] },
                    { featureType: "poi.park", elementType: "labels.text.fill", stylers: [{ color: "#616161" }] },
                    { featureType: "poi.park", elementType: "labels.text.stroke", stylers: [{ color: "#1b1b1b" }] },
                    { featureType: "road", elementType: "geometry.fill", stylers: [{ color: "#2c2c2c" }] },
                    { featureType: "road", elementType: "labels.text.fill", stylers: [{ color: "#8a8a8a" }] },
                    { featureType: "road.arterial", elementType: "geometry", stylers: [{ color: "#373737" }] },
                    { featureType: "road.highway", elementType: "geometry", stylers: [{ color: "#3c3c3c" }] },
                    { featureType: "road.highway.controlled_access", elementType: "geometry", stylers: [{ color: "#4e4e4e" }] },
                    { featureType: "road.local", elementType: "labels.text.fill", stylers: [{ color: "#616161" }] },
                    { featureType: "transit", elementType: "labels.text.fill", stylers: [{ color: "#757575" }] },
                    { featureType: "water", elementType: "geometry", stylers: [{ color: "#000000" }] },
                    { featureType: "water", elementType: "labels.text.fill", stylers: [{ color: "#3d3d3d" }] }
                ];

                let savedTheme = safeStorage.getItem('tg_map_theme') || 'dark';

                const getThemeOptions = (theme) => {
                    if (theme === 'satellite') {
                        return { mapTypeId: 'hybrid', styles: [] };
                    }
                    if (theme === 'light') {
                        return { mapTypeId: 'roadmap', styles: [] };
                    }
                    return { mapTypeId: 'roadmap', styles: darkMapStyles };
                };

                const initialThemeOpts = getThemeOptions(savedTheme);

                const map = new google.maps.Map(mapContainer, {
                    center: { lat: 33.98, lng: -118.15 },
                    zoom: 10,
                    styles: initialThemeOpts.styles,
                    mapTypeId: initialThemeOpts.mapTypeId,
                    mapTypeControl: false,
                    streetViewControl: false,
                    fullscreenControl: false,
                    zoomControl: true,
                    gestureHandling: 'greedy'
                });
                window._gavilanGoogleMap = map;

                clearTimeout(mapTilesTimer);
                mapTilesTimer = setTimeout(() => {
                    if (!mapInitialized) {
                        console.warn('Google Maps tiles did not finish loading; showing accessible fallback.');
                        renderMapFallback();
                    }
                }, 12000);

                google.maps.event.addListenerOnce(map, 'tilesloaded', () => {
                    clearTimeout(mapTilesTimer);
                    mapInitialized = true;
                });

                const setMapTheme = (theme) => {
                    savedTheme = theme;
                    safeStorage.setItem('tg_map_theme', theme);
                    const opts = getThemeOptions(theme);
                    map.setMapTypeId(opts.mapTypeId);
                    map.setOptions({ styles: opts.styles });

                    const themeBtns = document.querySelectorAll('.map-theme-btn');
                    themeBtns.forEach(btn => {
                        const isActive = btn.getAttribute('data-theme') === theme;
                        btn.classList.toggle('is-active', isActive);
                        btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
                    });
                };

                const themeBtns = document.querySelectorAll('.map-theme-btn');
                themeBtns.forEach(btn => {
                    btn.addEventListener('click', () => {
                        const theme = btn.getAttribute('data-theme');
                        if (theme) setMapTheme(theme);
                    });
                });

                setMapTheme(savedTheme);

                const bounds = new google.maps.LatLngBounds();
                const infoWindow = new google.maps.InfoWindow();
                window._gavilanInfoWindow = infoWindow;

                const pinIcon = {
                    path: "M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z",
                    fillColor: "#DA291C",
                    fillOpacity: 1,
                    strokeColor: "#FFC72C",
                    strokeWeight: 2,
                    scale: 1.5,
                    anchor: new google.maps.Point(12, 22)
                };

                const activePinIcon = {
                    path: "M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z",
                    fillColor: "#DA291C",
                    fillOpacity: 1,
                    strokeColor: "#F5C424",
                    strokeWeight: 2.8,
                    scale: 1.85,
                    anchor: new google.maps.Point(12, 22)
                };

                const calcDistanceMiles = (lat1, lon1, lat2, lon2) => {
                    const R = 3958.8;
                    const dLat = (lat2 - lat1) * Math.PI / 180;
                    const dLon = (lon2 - lon1) * Math.PI / 180;
                    const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                        Math.sin(dLon/2) * Math.sin(dLon/2);
                    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
                };

                let userInteractedWithMap = false;
                window._gavilanUserInteracted = false;
                const markMapInteracted = () => {
                    userInteractedWithMap = true;
                    window._gavilanUserInteracted = true;
                };

                const markers = gavilanLocations.map(loc => {
                    const marker = new google.maps.Marker({
                        position: { lat: loc.lat, lng: loc.lng },
                        map: map,
                        title: loc.name,
                        icon: pinIcon
                    });

                    bounds.extend(marker.getPosition());
                    marker._gavilanData = loc;

                    marker.addListener('click', () => {
                        markMapInteracted();
                        markers.forEach(m => {
                            m.setIcon(m === marker ? activePinIcon : pinIcon);
                            m.setZIndex(m === marker ? 9990 : 100);
                        });
                        window._activeGavilanMarker = marker;
                        infoWindow.setContent(buildPopupContent(loc, loc._lastDistance ?? null));
                        infoWindow.open({ map, anchor: marker, shouldFocus: false });
                    });

                    return marker;
                });

                window._gavilanMarkers = markers;
                window._gavilanBounds = bounds;

                // Resilient 3-Tier Geolocation "Find Me" Engine
                const locateBtn = document.getElementById('map-locate-btn');
                const nearestInfo = document.getElementById('map-nearest-info');
                const nearestText = document.getElementById('map-nearest-text');
                let userMarker = null;
                let userHaloMarker = null;
                let lastNearestTarget = null;

                const focusNearestOnMap = (userLatLng, nearest, nearestMarker, minDist) => {
                    if (!nearest || !nearestMarker) return;
                    markMapInteracted();

                    markers.forEach(m => {
                        const isTarget = (m === nearestMarker);
                        m.setIcon(isTarget ? activePinIcon : pinIcon);
                        m.setZIndex(isTarget ? 9995 : 100);
                    });

                    if (minDist <= 42 && userLatLng) {
                        const userBounds = new google.maps.LatLngBounds();
                        userBounds.extend(userLatLng);
                        userBounds.extend(nearestMarker.getPosition());
                        const mapH = mapContainer.clientHeight || 540;
                        const topPad = Math.max(240, Math.min(315, Math.round(mapH * 0.52)));
                        map.fitBounds(userBounds, {
                            top: topPad,
                            right: 90,
                            bottom: 55,
                            left: 90
                        });
                        google.maps.event.addListenerOnce(map, 'idle', () => {
                            const z = map.getZoom();
                            if (z > 13) map.setZoom(13);
                            else if (z < 11 && minDist <= 12) map.setZoom(12);
                        });
                    } else {
                        map.panTo(nearestMarker.getPosition());
                        map.setZoom(13);
                        map.panBy(0, -95);
                    }

                    setTimeout(() => {
                        window._activeGavilanMarker = nearestMarker;
                        infoWindow.setContent(buildPopupContent(nearest, minDist));
                        infoWindow.open({ map, anchor: nearestMarker, shouldFocus: false });
                    }, 220);
                };

                const applyUserCoordinates = (lat, lng) => {
                    const userLatLng = { lat: Number(lat), lng: Number(lng) };
                    markMapInteracted();

                    if (userHaloMarker) userHaloMarker.setMap(null);
                    if (userMarker) userMarker.setMap(null);

                    userHaloMarker = new google.maps.Marker({
                        position: userLatLng,
                        map: map,
                        clickable: false,
                        icon: {
                            path: google.maps.SymbolPath.CIRCLE,
                            fillColor: "#3B82F6",
                            fillOpacity: 0.22,
                            strokeColor: "#60A5FA",
                            strokeWeight: 1.5,
                            scale: 18
                        },
                        zIndex: 9998
                    });

                    userMarker = new google.maps.Marker({
                        position: userLatLng,
                        map: map,
                        title: currentLang === 'es' ? 'Tu ubicación actual' : 'Your Current Location',
                        icon: {
                            path: google.maps.SymbolPath.CIRCLE,
                            fillColor: "#2563EB",
                            fillOpacity: 1,
                            strokeColor: "#FFFFFF",
                            strokeWeight: 3,
                            scale: 8.5
                        },
                        zIndex: 9999
                    });

                    userMarker.addListener('click', () => {
                        markMapInteracted();
                        infoWindow.setContent(`<div class="map-popup map-popup--user"><div class="map-popup-city">${currentLang === 'es' ? 'Tu ubicación actual' : 'Your Current Location'}</div></div>`);
                        infoWindow.open({ map, anchor: userMarker, shouldFocus: false });
                    });

                    let nearest = null;
                    let minDist = Infinity;
                    let nearestMarker = null;

                    markers.forEach(m => {
                        const loc = m._gavilanData;
                        loc._isNearest = false;
                        const d = calcDistanceMiles(userLatLng.lat, userLatLng.lng, loc.lat, loc.lng);
                        loc._lastDistance = d;
                        if (d < minDist) {
                            minDist = d;
                            nearest = loc;
                            nearestMarker = m;
                        }
                    });

                    if (nearest) {
                        nearest._isNearest = true;
                        lastNearestTarget = { userLatLng, nearest, nearestMarker, minDist };
                    }

                    if (nearest && nearestInfo && nearestText) {
                        const conciseNameMap = currentLang === 'es'
                            ? {
                                'la-central': 'Los Ángeles (Central y Washington)',
                                'la-broadway': 'Los Ángeles (Vernon y Broadway)',
                                'slauson': 'Los Ángeles (Slauson y Broadway)'
                            }
                            : {
                                'la-central': 'Los Angeles (Central & Washington)',
                                'la-broadway': 'Los Angeles (Vernon & Broadway)',
                                'slauson': 'Los Angeles (Slauson & Broadway)'
                            };
                        const shortLabel = conciseNameMap[nearest.slug] || nearest.city || nearest.name;
                        nearestText.textContent = currentLang === 'es'
                            ? `Más cercano: ${shortLabel} (${minDist.toFixed(1)} mi)`
                            : `Nearest: ${shortLabel} (${minDist.toFixed(1)} mi)`;
                        nearestInfo.style.display = 'inline-flex';
                        nearestInfo.setAttribute('role', 'button');
                        nearestInfo.setAttribute('tabindex', '0');
                        nearestInfo.setAttribute('title', currentLang === 'es' ? 'Centrar en tienda más cercana' : 'Center on nearest store');
                    }

                    focusNearestOnMap(userLatLng, nearest, nearestMarker, minDist);
                };

                const fetchIpGeoFallback = async () => {
                    try {
                        const ctrl = new AbortController();
                        const tid = setTimeout(() => ctrl.abort(), 3500);
                        const r = await fetch('/api/geo/', {
                            method: 'GET',
                            credentials: 'same-origin',
                            signal: ctrl.signal,
                            headers: { 'Accept': 'application/json' }
                        });
                        clearTimeout(tid);
                        if (!r.ok) return null;
                        const d = await r.json();
                        if (!d || d.ok !== true) return null;
                        const lat = parseFloat(d.lat);
                        const lng = parseFloat(d.lng);
                        if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
                            return { lat, lng };
                        }
                    } catch (_) {}
                    return null;
                };

                const getPositionPromise = (options) => new Promise((resolve, reject) => {
                    if (!navigator.geolocation) {
                        reject({ code: 2, message: 'Geolocation API unavailable' });
                        return;
                    }
                    navigator.geolocation.getCurrentPosition(resolve, reject, options);
                });

                if (nearestInfo && !nearestInfo._tgClickBound) {
                    nearestInfo._tgClickBound = true;
                    const reFocus = () => {
                        if (lastNearestTarget) {
                            focusNearestOnMap(
                                lastNearestTarget.userLatLng,
                                lastNearestTarget.nearest,
                                lastNearestTarget.nearestMarker,
                                lastNearestTarget.minDist
                            );
                        }
                    };
                    nearestInfo.addEventListener('click', reFocus);
                    nearestInfo.addEventListener('keydown', (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            reFocus();
                        }
                    });
                }

                const runFindMe = async () => {
                    if (!locateBtn) return;
                    markMapInteracted();

                    locateBtn.classList.add('locating');
                    locateBtn.disabled = true;
                    const btnSpan = locateBtn.querySelector('span');
                    const defaultLabel = currentLang === 'es' ? 'Mi Ubicación' : 'Find Me';
                    if (btnSpan) btnSpan.textContent = currentLang === 'es' ? 'Ubicando' : 'Locating';

                    let coords = null;
                    let permissionDenied = false;

                    // Tier 1: High-accuracy GPS lock (up to 4.5s)
                    try {
                        const pos = await getPositionPromise({
                            enableHighAccuracy: true,
                            timeout: 4500,
                            maximumAge: 120000
                        });
                        coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
                    } catch (err1) {
                        if (err1 && err1.code === 1) {
                            permissionDenied = true;
                        } else {
                            // Tier 2: Fast Wi-Fi / Network triangulation fallback (up to 5s)
                            try {
                                const pos2 = await getPositionPromise({
                                    enableHighAccuracy: false,
                                    timeout: 5000,
                                    maximumAge: 600000
                                });
                                coords = { lat: pos2.coords.latitude, lng: pos2.coords.longitude };
                            } catch (err2) {
                                if (err2 && err2.code === 1) {
                                    permissionDenied = true;
                                }
                            }
                        }
                    }

                    // Tier 3: Geo-IP fallback when hardware GPS/Wi-Fi sensor is unavailable (never if user denied permission)
                    if (!coords && !permissionDenied) {
                        coords = await fetchIpGeoFallback();
                    }

                    locateBtn.classList.remove('locating');
                    locateBtn.disabled = false;

                    if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) {
                        applyUserCoordinates(coords.lat, coords.lng);
                        if (btnSpan) btnSpan.textContent = currentLang === 'es' ? 'Ubicado' : 'Located';
                        setTimeout(() => {
                            if (btnSpan) btnSpan.textContent = currentLang === 'es' ? 'Mi Ubicación' : 'Find Me';
                        }, 2800);
                    } else {
                        if (btnSpan) btnSpan.textContent = defaultLabel;
                        if (nearestText && nearestInfo) {
                            nearestText.textContent = permissionDenied
                                ? (currentLang === 'es'
                                    ? 'Permiso de ubicación bloqueado en el navegador.'
                                    : 'Location permission is blocked in your browser.')
                                : (currentLang === 'es'
                                    ? 'No se pudo detectar tu ubicación en este momento.'
                                    : 'Unable to detect your location right now.');
                            nearestInfo.style.display = 'inline-flex';
                        }
                    }
                };

                window._triggerGavilanFindMe = runFindMe;

                if (locateBtn && !locateBtn._tgLocateBound) {
                    locateBtn._tgLocateBound = true;
                    locateBtn.addEventListener('click', () => {
                        if (typeof window._triggerGavilanFindMe === 'function') {
                            window._triggerGavilanFindMe();
                        }
                    });
                }

                const fitAllStoresToViewport = () => {
                    if (!map || !bounds) return;
                    const w = mapContainer.clientWidth || window.innerWidth;
                    const h = mapContainer.clientHeight || window.innerHeight;
                    if (w < 40 || h < 40) return;
                    const padY = Math.max(22, Math.min(48, Math.round(h * 0.075)));
                    const padX = Math.max(24, Math.min(56, Math.round(w * 0.06)));
                    google.maps.event.trigger(map, 'resize');
                    map.fitBounds(bounds, {
                        top: padY,
                        right: padX,
                        bottom: padY,
                        left: padX
                    });
                };
                window._fitAllGavilanStores = fitAllStoresToViewport;

                map.addListener('dragstart', markMapInteracted);
                map.addListener('zoom_changed', () => {
                    // Only mark interacted if user manually zoomed after initial load
                });

                if (typeof ResizeObserver !== 'undefined') {
                    let roTimer = null;
                    const mapResizeObserver = new ResizeObserver(() => {
                        clearTimeout(roTimer);
                        roTimer = setTimeout(() => {
                            if (!userInteractedWithMap && !window._gavilanUserInteracted) {
                                fitAllStoresToViewport();
                            } else {
                                google.maps.event.trigger(map, 'resize');
                            }
                        }, 80);
                    });
                    mapResizeObserver.observe(mapContainer);
                }

                [60, 180, 420].forEach((delay) => {
                    setTimeout(() => {
                        if (!userInteractedWithMap && !window._gavilanUserInteracted) {
                            fitAllStoresToViewport();
                        }
                    }, delay);
                });

            } catch (err) {
                console.error('Error during Google Maps initialization:', err);
                clearTimeout(mapTilesTimer);
                mapInitialized = false;
                renderMapFallback();
            }
        }
    }

    const openMapModal = () => {
        if (!mapOverlay) return;
        mapOverlay.style.display = 'flex';
        mapOverlay.offsetHeight;
        mapOverlay.classList.add('is-open');
        document.body.style.overflow = 'hidden';
        trapFocus(mapOverlay);

        [80, 200, 420].forEach((delay) => {
            setTimeout(() => {
                if (!mapInitialized) {
                    if (delay === 80) initGavilanGoogleMap();
                } else if (!window._gavilanUserInteracted && typeof window._fitAllGavilanStores === 'function') {
                    window._fitAllGavilanStores();
                } else if (window._gavilanGoogleMap) {
                    google.maps.event.trigger(window._gavilanGoogleMap, 'resize');
                }
            }, delay);
        });
    };

    const closeMapModal = () => {
        if (!mapOverlay || !mapOverlay.classList.contains('is-open')) return;
        mapOverlay.classList.remove('is-open');
        setTimeout(() => {
            mapOverlay.style.display = 'none';
            document.body.style.overflow = '';
        }, 300);
        releaseFocus();
    };

    if (mapOpenBtn) mapOpenBtn.addEventListener('click', openMapModal);
    if (mapCloseBtn) mapCloseBtn.addEventListener('click', closeMapModal);

    if (mapOverlay) {
        mapOverlay.addEventListener('click', (e) => {
            if (e.target === mapOverlay) closeMapModal();
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && mapOverlay && mapOverlay.classList.contains('is-open')) {
            closeMapModal();
        }
    });

    const handleMapViewportResize = () => {
        if (window._gavilanGoogleMap) {
            const isModalOpen = mapOverlay && mapOverlay.classList.contains('is-open');
            const mapEl = document.getElementById('gavilan-map');
            const isInline = mapEl && !mapEl.closest('.map-modal-overlay');
            if (isModalOpen || isInline) {
                if (!window._gavilanUserInteracted && typeof window._fitAllGavilanStores === 'function') {
                    window._fitAllGavilanStores();
                } else {
                    google.maps.event.trigger(window._gavilanGoogleMap, 'resize');
                }
            }
        }
    };

    window.addEventListener('resize', handleMapViewportResize, { passive: true });
    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', handleMapViewportResize, { passive: true });
    }

    // Auto-initialize inline Google Map if container is embedded on page (e.g. /locations/)
    const inlineMapContainer = document.getElementById('gavilan-map');
    if (inlineMapContainer && !inlineMapContainer.closest('.map-modal-overlay')) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => initGavilanGoogleMap());
        } else {
            initGavilanGoogleMap();
        }
    }

    /* ==========================================================
       13. DISH PREVIEW LIGHTBOX MODAL
       ========================================================== */
    const lightboxOverlay = document.getElementById('lightbox-modal-overlay');
    const lightboxImg = document.getElementById('lightbox-img');
    const lightboxTitle = document.getElementById('lightbox-title');
    const lightboxDesc = document.getElementById('lightbox-desc');
    const lightboxCloseBtn = document.getElementById('lightbox-close');

    const openLightbox = (imgSrc, title, desc) => {
        if (!lightboxOverlay || !lightboxImg) return;
        lightboxImg.src = imgSrc;
        lightboxImg.alt = title || 'Tacos Gavilan';
        lightboxTitle.textContent = title || 'Tacos Gavilan';
        lightboxDesc.textContent = desc || 'Authentic Mexican food made fresh daily since 1992.';
        lightboxOverlay.style.display = 'flex';
        lightboxOverlay.offsetHeight;
        lightboxOverlay.classList.add('is-open');
        document.body.style.overflow = 'hidden';
        trapFocus(lightboxOverlay);
    };

    const closeLightbox = () => {
        if (!lightboxOverlay || !lightboxOverlay.classList.contains('is-open')) return;
        lightboxOverlay.classList.remove('is-open');
        setTimeout(() => {
            lightboxOverlay.style.display = 'none';
            document.body.style.overflow = '';
        }, 300);
        releaseFocus();
    };

    let showcaseSuppressNextClick = false;

    document.addEventListener('click', (e) => {
        if (showcaseSuppressNextClick && e.target.closest('.showcase-card')) {
            e.preventDefault();
            e.stopPropagation();
            showcaseSuppressNextClick = false;
            return;
        }
        const card = e.target.closest('.menu-item, .showcase-card');
        if (!card) return;
        if (e.target.tagName === 'A' || e.target.closest('a')) return;

        const img = card.querySelector('img');
        const nameEl = card.querySelector('.menu-item-name, .showcase-card-name');
        const descEl = card.querySelector('.menu-item-desc');

        if (img) {
            const titleText = nameEl ? nameEl.textContent.replace(/\s+/g, ' ').trim() : '';
            const descText = descEl ? descEl.textContent.trim() : '';
            openLightbox(img.src, titleText, descText);
        }
    });

    if (lightboxCloseBtn) lightboxCloseBtn.addEventListener('click', closeLightbox);

    if (lightboxOverlay) {
        lightboxOverlay.addEventListener('click', (e) => {
            if (e.target === lightboxOverlay) closeLightbox();
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && lightboxOverlay && lightboxOverlay.classList.contains('is-open')) {
            closeLightbox();
        }
    });

    /* ==========================================================
       14. LEGAL DIALOG CONTROLLER (PRIVACY, TERMS, ACCESSIBILITY)
       ========================================================== */
    const setupModal = (overlayId, openTriggerIds, closeTriggerIds) => {
        const overlay = document.getElementById(overlayId);
        if (!overlay) return;

        const openModal = (e) => {
            if (e) e.preventDefault();
            overlay.style.display = 'flex';
            overlay.offsetHeight;
            overlay.classList.add('is-open');
            document.body.style.overflow = 'hidden';
            trapFocus(overlay);
        };

        const closeModal = () => {
            if (!overlay.classList.contains('is-open')) return;
            overlay.classList.remove('is-open');
            setTimeout(() => {
                overlay.style.display = 'none';
                document.body.style.overflow = '';
            }, 300);
            releaseFocus();
        };

        openTriggerIds.forEach(id => {
            const btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', openModal);
        });

        closeTriggerIds.forEach(id => {
            const btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', closeModal);
        });

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeModal();
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && overlay.classList.contains('is-open')) {
                closeModal();
            }
        });
    };

    setupModal('privacy-modal-overlay', ['open-privacy-btn', 'contact-privacy-link'], ['privacy-modal-close']);
    setupModal('terms-modal-overlay', ['open-terms-btn'], ['terms-modal-close']);
    setupModal('accessibility-modal-overlay', ['open-accessibility-btn'], ['accessibility-modal-close']);

    const requestedLegalDialog = new URLSearchParams(window.location.search).get('legal');
    const legalDialogTriggers = {
        privacy: 'open-privacy-btn',
        terms: 'open-terms-btn',
        accessibility: 'open-accessibility-btn'
    };
    if (requestedLegalDialog && Object.prototype.hasOwnProperty.call(legalDialogTriggers, requestedLegalDialog)) {
        document.getElementById(legalDialogTriggers[requestedLegalDialog])?.click();
    }

    /* ==========================================================
       15. COOKIE CONSENT BANNER (HANDLED BY js/compliance-a11y.js)
       ========================================================== */
    // Unified granular CCPA/CPRA & GPC cookie consent is managed by js/compliance-a11y.js.

    /* ==========================================================
       16. MOBILE STICKY BOTTOM ACTION BAR CONTROLLER
       ========================================================== */
    const mobileStickyBar = document.getElementById('mobile-sticky-bar');

    const updateStickyBar = () => {
        if (!mobileStickyBar) return;
        if (window.innerWidth > 768) {
            mobileStickyBar.classList.remove('is-visible');
            return;
        }

        const isMenuOpen = document.body.classList.contains('menu-open');
        const isCookieOpen = document.body.classList.contains('has-cookie-banner');
        const isModalOpen = document.querySelector('.map-modal-overlay.is-open, .lightbox-modal-overlay.is-open, .privacy-modal-overlay.is-open, .store-details-modal-overlay.is-open, .tg-order-modal-overlay.is-open');

        if (isMenuOpen || isModalOpen || isCookieOpen) {
            mobileStickyBar.classList.remove('is-visible');
            return;
        }

        if (window.scrollY > 280) {
            mobileStickyBar.classList.add('is-visible');
        } else {
            mobileStickyBar.classList.remove('is-visible');
        }
    };

    if (mobileStickyBar) {
        window.addEventListener('scroll', updateStickyBar, { passive: true });
        window.addEventListener('resize', updateStickyBar, { passive: true });
        updateStickyBar();
    }

    /* ==========================================================
       17. FOOTER MARQUEE FULL-WIDTH DUAL-TRACK CONTROLLER
       Ensures brand logos loop seamlessly across any screen resolution (iPhone, Android, 1080p, 4K).
       Driven by requestAnimationFrame translate3d for 100% iOS Safari / WebKit reliability.
       ========================================================== */
    const initFooterMarquee = () => {
        const marquee = document.querySelector('.footer-marquee');
        if (!marquee) return;

        let track = marquee.querySelector('.footer-marquee-track');
        // Backward compatibility if legacy .marquee-content is loaded
        if (!track) {
            const legacyContent = marquee.querySelector('.marquee-content');
            if (legacyContent) {
                track = document.createElement('div');
                track.className = 'footer-marquee-track';
                legacyContent.className = 'footer-marquee-set';
                track.appendChild(legacyContent);
                marquee.appendChild(track);
            }
        }
        if (!track) return;

        let sets = Array.from(track.querySelectorAll('.footer-marquee-set'));
        if (sets.length === 0) return;

        // Ensure at least 3 sets exist so iOS/Android/4K screens never show a gap
        while (sets.length < 3) {
            const clone = sets[0].cloneNode(true);
            clone.setAttribute('aria-hidden', 'true');
            track.appendChild(clone);
            sets = Array.from(track.querySelectorAll('.footer-marquee-set'));
        }

        marquee.classList.add('js-footer-marquee-ready');
        sets.forEach(s => {
            s.style.animation = 'none';
            s.style.webkitAnimation = 'none';
        });

        // Force eager loading on footer marquee images so iOS Safari measures real widths immediately
        track.querySelectorAll('img').forEach(img => {
            img.setAttribute('loading', 'eager');
            img.setAttribute('draggable', 'false');
        });

        let setWidth = 0;
        let offsetX = 0;
        let lastFrameTime = performance.now();
        const footerSpeed = 0.042; // ~42 px/sec steady infinite scroll

        const updateFooterMeasurements = () => {
            const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1920;
            const primarySet = sets[0];
            if (!primarySet) return;

            let currentWidth = primarySet.scrollWidth || primarySet.getBoundingClientRect().width;
            let safetyLimit = 0;
            while (currentWidth > 0 && currentWidth < viewportWidth + 400 && safetyLimit < 4) {
                const items = Array.from(primarySet.children);
                items.forEach(child => {
                    primarySet.appendChild(child.cloneNode(true));
                });
                currentWidth = primarySet.scrollWidth || primarySet.getBoundingClientRect().width;
                safetyLimit++;
            }

            for (let i = 1; i < sets.length; i++) {
                if (sets[i].children.length !== primarySet.children.length) {
                    sets[i].innerHTML = primarySet.innerHTML;
                }
            }

            const rectW = primarySet.getBoundingClientRect().width || primarySet.offsetWidth || primarySet.scrollWidth;
            if (rectW > 0) setWidth = rectW;
        };

        updateFooterMeasurements();
        window.addEventListener('load', updateFooterMeasurements);
        window.addEventListener('resize', updateFooterMeasurements, { passive: true });
        track.querySelectorAll('img').forEach(img => {
            if (!img.complete) {
                img.addEventListener('load', updateFooterMeasurements, { once: true });
            }
        });

        const tickFooter = () => {
            const now = performance.now();
            const dt = Math.min(64, Math.max(1, now - lastFrameTime));
            lastFrameTime = now;

            if (setWidth <= 0) updateFooterMeasurements();

            const stopAnim = document.documentElement.classList.contains('tg-stop-animations');
            if (!stopAnim && setWidth > 0) {
                offsetX -= footerSpeed * dt;
                if (offsetX <= -setWidth) {
                    offsetX = offsetX % setWidth;
                }
                const tx = 'translate3d(' + offsetX.toFixed(2) + 'px, 0, 0)';
                for (let i = 0; i < sets.length; i++) {
                    sets[i].style.webkitTransform = tx;
                    sets[i].style.transform = tx;
                }
            }
            requestAnimationFrame(tickFooter);
        };

        requestAnimationFrame(tickFooter);
    };

    initFooterMarquee();

    /* ==========================================================
       17b. INTERACTIVE SHOWCASE CAROUSEL (PER-CARD CIRCULAR RECYCLING)
       Consolidates all showcase cards into a single continuous flex strip
       and recycles offscreen cards one-by-one so translate3d offsetX stays
       strictly within [-2*cardStep, -cardStep] (~-512px .. -256px on iPhone).
       Eliminates iOS Safari / WebKit 2048px GPU texture cutoff, offscreen
       flex-sibling culling after Super Quesadilla, and synthetic mousedown freezes.
       ========================================================== */
    const initInteractiveShowcaseMarquee = () => {
        const track = document.querySelector('.showcase .marquee-track');
        if (!track) return;
        const sets = Array.from(track.querySelectorAll('.marquee-set'));
        if (sets.length === 0) return;

        const strip = sets[0];
        const baseCards = Array.from(strip.querySelectorAll('.showcase-card'));
        if (baseCards.length === 0) return;

        // Remove duplicate .marquee-set containers and consolidate into a single strip
        for (let i = 1; i < sets.length; i++) {
            sets[i].remove();
        }

        // Populate strip with 3 full cycles (27 cards) so even ultra-wide 4K monitors
        // and fast swipe gestures have plenty of buffered cards on both sides
        while (strip.children.length < baseCards.length * 3) {
            baseCards.forEach(card => {
                const clone = card.cloneNode(true);
                clone.setAttribute('aria-hidden', 'true');
                const cloneImg = clone.querySelector('img');
                if (cloneImg) cloneImg.setAttribute('alt', '');
                strip.appendChild(clone);
            });
        }

        track.classList.add('js-marquee-ready');
        strip.style.animation = 'none';
        strip.style.webkitAnimation = 'none';
        strip.style.paddingRight = '0px';

        // Force eager loading & decode on all showcase images so iPhone never shows blank boxes
        const allImgs = strip.querySelectorAll('img');
        allImgs.forEach(img => {
            img.setAttribute('loading', 'eager');
            img.setAttribute('decoding', 'sync');
            img.setAttribute('draggable', 'false');
            img.addEventListener('dragstart', e => e.preventDefault());
        });

        const getCardStep = () => {
            const ch = strip.children;
            if (ch.length >= 2) {
                const diff = ch[1].offsetLeft - ch[0].offsetLeft;
                if (diff > 50) return diff;
                const r0 = ch[0].getBoundingClientRect();
                const r1 = ch[1].getBoundingClientRect();
                if (r1.left - r0.left > 50) return r1.left - r0.left;
            }
            if (ch.length >= 1) {
                const w = ch[0].getBoundingClientRect().width || ch[0].offsetWidth || 240;
                const gap = parseFloat(window.getComputedStyle(strip).columnGap || window.getComputedStyle(strip).gap || '16') || 16;
                return w + gap;
            }
            return 256;
        };

        let cardStep = getCardStep();
        // Pre-buffer 1 card offscreen to the left so offsetX starts at -cardStep
        if (strip.lastElementChild && strip.firstElementChild) {
            strip.insertBefore(strip.lastElementChild, strip.firstElementChild);
        }
        let offsetX = -cardStep;

        let isDragging = false;
        let touchActive = false;
        let lastTouchTime = 0;
        let startX = 0;
        let startY = 0;
        let lastX = 0;
        let lastMoveTime = performance.now();
        let totalDragDistance = 0;
        let touchDirectionLocked = null; // 'horizontal' | 'vertical' | null

        // Velocity in px/ms (negative = moving left/forward, positive = moving right/backward)
        const baseCruiseSpeed = 0.055; // ~55 px/sec steady auto-scroll
        let cruiseDirection = -1;      // -1 = left, +1 = right
        let dragVelocity = 0;          // instantaneous pointer/finger velocity (px/ms)
        let inertiaVelocity = 0;       // extra momentum after release (px/ms)
        let lastFrameTime = performance.now();
        let lastTickTime = performance.now();
        let rafId = 0;

        const updateMeasurements = () => {
            const s = getCardStep();
            if (s > 50) cardStep = s;
        };

        window.addEventListener('load', updateMeasurements);
        window.addEventListener('resize', updateMeasurements, { passive: true });
        allImgs.forEach(img => {
            if (!img.complete) {
                img.addEventListener('load', updateMeasurements, { once: true });
            }
        });

        const renderPosition = () => {
            const s = getCardStep();
            if (s > 50) cardStep = s;

            if (cardStep > 50 && strip.children.length >= 4) {
                let guard = 0;
                while (offsetX <= -2 * cardStep && guard < 30) {
                    strip.appendChild(strip.firstElementChild);
                    offsetX += cardStep;
                    guard++;
                }
                guard = 0;
                while (offsetX > -cardStep && guard < 30) {
                    strip.insertBefore(strip.lastElementChild, strip.firstElementChild);
                    offsetX -= cardStep;
                    guard++;
                }
            }

            const tx = 'translate3d(' + offsetX.toFixed(2) + 'px, 0, 0)';
            strip.style.webkitTransform = tx;
            strip.style.transform = tx;
        };

        renderPosition();

        const finishDrag = () => {
            touchActive = false;
            touchDirectionLocked = null;
            if (!isDragging) return;
            isDragging = false;
            track.classList.remove('is-dragging');

            const clampedVel = Math.max(-3.5, Math.min(3.5, dragVelocity));
            inertiaVelocity = clampedVel;
            if (Math.abs(clampedVel) > 0.04) {
                cruiseDirection = clampedVel > 0 ? 1 : -1;
            }
        };

        const tick = () => {
            const now = performance.now();
            lastTickTime = now;
            const dt = Math.min(64, Math.max(1, now - lastFrameTime));
            lastFrameTime = now;

            // Unconditional idle-drag safety watchdog: if any touch or mouse drag stopped
            // firing move events for >500ms, release drag immediately so auto-scroll never freezes
            if (isDragging && (now - lastMoveTime > 500)) {
                finishDrag();
            }

            const stopAnim = document.documentElement.classList.contains('tg-stop-animations');

            if (!isDragging) {
                if (Math.abs(inertiaVelocity) > 0.002) {
                    offsetX += inertiaVelocity * dt;
                    const friction = Math.pow(0.95, dt / 16.67);
                    inertiaVelocity *= friction;
                } else {
                    inertiaVelocity = 0;
                }

                if (!stopAnim) {
                    offsetX += cruiseDirection * baseCruiseSpeed * dt;
                }
                renderPosition();
            } else {
                if (now - lastMoveTime > 60) {
                    dragVelocity *= 0.5;
                }
            }

            rafId = requestAnimationFrame(tick);
        };

        // iOS Safari keep-alive heartbeat: restarts RAF if WebKit suspends it during scroll/tab switch
        setInterval(() => {
            if (!document.hidden && (performance.now() - lastTickTime > 350)) {
                lastFrameTime = performance.now();
                cancelAnimationFrame(rafId);
                rafId = requestAnimationFrame(tick);
            }
        }, 400);

        window.addEventListener('pageshow', () => {
            finishDrag();
            lastFrameTime = performance.now();
            cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(tick);
        });

        const beginActiveDrag = (clientX) => {
            updateMeasurements();
            isDragging = true;
            lastX = clientX;
            lastMoveTime = performance.now();
            totalDragDistance = 0;
            dragVelocity = 0;
            inertiaVelocity = 0;
            showcaseSuppressNextClick = false;
            track.classList.add('is-dragging');
        };

        const moveDrag = (clientX) => {
            if (!isDragging) return;
            const now = performance.now();
            const dx = clientX - lastX;
            const dt = Math.max(4, now - lastMoveTime);

            lastX = clientX;
            lastMoveTime = now;
            totalDragDistance += Math.abs(dx);

            if (totalDragDistance > 6) {
                showcaseSuppressNextClick = true;
            }

            offsetX += dx;
            renderPosition();

            const instantVel = dx / dt;
            dragVelocity = dragVelocity * 0.35 + instantVel * 0.65;
            if (Math.abs(dx) > 1.2) {
                cruiseDirection = dx > 0 ? 1 : -1;
            }
        };

        // 1. Touch Events for Mobile Phones & Tablets (iOS Safari + Android Chrome)
        track.addEventListener('touchstart', (e) => {
            lastTouchTime = performance.now();
            if (!e.touches || e.touches.length !== 1) return;
            const t = e.touches[0];
            touchActive = true;
            startX = t.clientX;
            startY = t.clientY;
            lastX = t.clientX;
            lastMoveTime = performance.now();
            touchDirectionLocked = null;
            showcaseSuppressNextClick = false;
        }, { passive: true });

        track.addEventListener('touchmove', (e) => {
            lastTouchTime = performance.now();
            if (!touchActive || !e.touches || e.touches.length !== 1) return;
            const t = e.touches[0];
            if (!touchDirectionLocked) {
                const totalDx = Math.abs(t.clientX - startX);
                const totalDy = Math.abs(t.clientY - startY);
                if (totalDx > 6 || totalDy > 6) {
                    if (totalDx > totalDy) {
                        touchDirectionLocked = 'horizontal';
                        beginActiveDrag(t.clientX);
                    } else {
                        touchDirectionLocked = 'vertical';
                        finishDrag();
                        return;
                    }
                } else {
                    return;
                }
            }
            if (touchDirectionLocked === 'vertical') {
                finishDrag();
                return;
            }
            if (touchDirectionLocked === 'horizontal') {
                if (e.cancelable) e.preventDefault();
                moveDrag(t.clientX);
            }
        }, { passive: false });

        const onTouchEndOrCancel = () => {
            lastTouchTime = performance.now();
            finishDrag();
        };
        track.addEventListener('touchend', onTouchEndOrCancel, { passive: true });
        track.addEventListener('touchcancel', onTouchEndOrCancel, { passive: true });
        window.addEventListener('touchend', onTouchEndOrCancel, { passive: true });
        window.addEventListener('touchcancel', onTouchEndOrCancel, { passive: true });
        window.addEventListener('blur', finishDrag);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) finishDrag();
            lastFrameTime = performance.now();
        });

        // 2. Mouse Events for Desktop (strictly ignore synthetic mouse events after touch on iOS)
        track.addEventListener('mousedown', (e) => {
            if (performance.now() - lastTouchTime < 1500) return;
            if (e.button !== 0) return;
            e.preventDefault();
            touchActive = false;
            touchDirectionLocked = null;
            startX = e.clientX;
            startY = e.clientY;
            beginActiveDrag(e.clientX);
        });

        window.addEventListener('mousemove', (e) => {
            if (performance.now() - lastTouchTime < 1500) return;
            if (!isDragging || touchActive) return;
            if (typeof e.buttons === 'number' && e.buttons === 0) {
                finishDrag();
                return;
            }
            moveDrag(e.clientX);
        }, { passive: true });

        window.addEventListener('mouseup', () => {
            if (!isDragging || touchActive) return;
            finishDrag();
        });

        // 3. Horizontal wheel / two-finger trackpad swipe support
        track.addEventListener('wheel', (e) => {
            const horiz = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : (e.shiftKey ? e.deltaY : 0);
            if (Math.abs(horiz) > 0.5) {
                e.preventDefault();
                offsetX -= horiz;
                inertiaVelocity = Math.max(-2.5, Math.min(2.5, -horiz * 0.04));
                cruiseDirection = horiz > 0 ? -1 : 1;
                renderPosition();
            }
        }, { passive: false });

        rafId = requestAnimationFrame(tick);
    };

        initInteractiveShowcaseMarquee();

    /* ==========================================================
       18. STORE DETAILS MODAL CONTROLLER (BILINGUAL IN-PAGE MODAL)
       Intercepts "Store Details" / "Details" links on Homepage and
       Locations page to display a rich modal instead of navigating away.
       Also auto-opens when ?store={slug} is present in the URL.
       ========================================================== */
    const storeCatalogBySlug = {
        'la-central': {
            code: 'LACENTRAL',
            thumb: '/img/Central_Gavilan_small-600.jpg',
            noteEn: 'Dining Room closes 1 hr earlier (1 AM / 2 AM / 3 AM); Drive-Thru open until listed close.',
            noteEs: 'El comedor cierra 1 h antes (1 AM / 2 AM / 3 AM); el Drive-Thru permanece abierto hasta el cierre.',
            rows: [
                { dayEn: 'Sun – Wed', dayEs: 'Dom – Mié', time: '8:00 AM – 2:00 AM', highlight: false },
                { dayEn: 'Thursday', dayEs: 'Jueves', time: '8:00 AM – 3:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '8:00 AM – 4:00 AM', highlight: true }
            ]
        },
        'lynwood': {
            code: 'LYNWOOD',
            thumb: '/img/lynwood_thumb_new-600.jpg',
            rows: [
                { dayEn: 'Sun – Wed', dayEs: 'Dom – Mié', time: '10:00 AM – 1:00 AM', highlight: false },
                { dayEn: 'Thursday', dayEs: 'Jueves', time: '10:00 AM – 2:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'la-broadway': {
            code: 'LABROADWY',
            thumb: '/img/broadway_thumb-600.jpg',
            rows: [
                { dayEn: 'Mon – Wed', dayEs: 'Lun – Mié', time: '8:00 AM – 1:00 AM', highlight: false },
                { dayEn: 'Thu & Sun', dayEs: 'Jue y Dom', time: '8:00 AM – 2:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '8:00 AM – 4:00 AM', highlight: true }
            ]
        },
        'norwalk': {
            code: 'NORWALK',
            thumb: '/img/norwalk_thumb.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 1:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'slauson': {
            code: 'SLAUSON',
            thumb: '/img/broadway_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 1:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'rialto': {
            code: 'RIALTO',
            thumb: '/img/rioalto_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 2:00 AM', highlight: true }
            ]
        },
        'west-covina': {
            code: 'WCOVINA',
            thumb: '/img/azusa_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 1:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'south-gate': {
            code: 'SOUTHGATE',
            thumb: '/img/south_gate_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'downey': {
            code: 'DOWNEY',
            thumb: '/img/downeylocation-600.jpg',
            rows: [
                { dayEn: 'Sun – Wed', dayEs: 'Dom – Mié', time: '10:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Thursday', dayEs: 'Jueves', time: '10:00 AM – 1:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'hollywood': {
            code: 'HOLLYWOOD',
            thumb: '/img/Hollywood_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '9:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '9:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'santa-ana': {
            code: 'SANTAANA',
            thumb: '/img/Santa_Ana_Gavilan_small-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 2:00 AM', highlight: true }
            ]
        },
        'huntington-park': {
            code: 'HPARK',
            thumb: '/img/hp_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Wed', dayEs: 'Dom – Mié', time: '10:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Thursday', dayEs: 'Jueves', time: '10:00 AM – 1:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 3:00 AM', highlight: true }
            ]
        },
        'la-puente': {
            code: 'LAPUENTE',
            thumb: '/img/Gavilan-Location-Thumbs-La_Puente.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 2:00 AM', highlight: true }
            ]
        },
        'azusa': {
            code: 'AZUSA',
            thumb: '/img/azusa_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 11:00 PM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 12:00 AM', highlight: true }
            ]
        },
        'bell': {
            code: 'BELL',
            thumb: '/img/bell_thumb-600.jpg',
            rows: [
                { dayEn: 'Sun – Thu', dayEs: 'Dom – Jue', time: '10:00 AM – 12:00 AM', highlight: false },
                { dayEn: 'Fri – Sat', dayEs: 'Vie – Sáb', time: '10:00 AM – 2:00 AM', highlight: true }
            ]
        }
    };

    let activeStoreSlug = null;

    const ensureStoreDetailsModalDom = () => {
        let overlay = document.getElementById('store-details-modal-overlay');
        if (overlay) return overlay;

        const styleEl = document.createElement('style');
        styleEl.id = 'store-details-modal-styles';
        styleEl.textContent = `
            .store-details-modal-overlay {
                position: fixed;
                inset: 0;
                z-index: 10050;
                background: rgba(0, 0, 0, 0.82);
                backdrop-filter: blur(10px);
                -webkit-backdrop-filter: blur(10px);
                display: none;
                align-items: center;
                justify-content: center;
                padding: 1rem;
                opacity: 0;
                transition: opacity 0.25s ease;
            }
            .store-details-modal-overlay.is-open {
                opacity: 1;
            }
            .store-details-modal {
                position: relative;
                width: 100%;
                max-width: 480px;
                max-height: 92dvh;
                overflow-y: auto;
                background: #161412;
                border: 1px solid rgba(255, 199, 44, 0.28);
                border-radius: 18px;
                box-shadow: 0 28px 80px rgba(0, 0, 0, 0.85);
                color: #ffffff;
                transform: translateY(14px) scale(0.98);
                transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1);
            }
            .store-details-modal-overlay.is-open .store-details-modal {
                transform: translateY(0) scale(1);
            }
            .store-modal-banner {
                position: relative;
                width: 100%;
                height: 165px;
                background: #222;
                overflow: hidden;
            }
            .store-modal-banner img {
                width: 100%;
                height: 100%;
                object-fit: cover;
                display: block;
            }
            .store-modal-banner::after {
                content: '';
                position: absolute;
                inset: 0;
                background: linear-gradient(180deg, rgba(0,0,0,0.35) 0%, rgba(22,20,18,0.98) 100%);
            }
            .store-modal-close {
                position: absolute;
                top: 12px;
                right: 12px;
                z-index: 3;
                width: 42px;
                height: 42px;
                border-radius: 50%;
                background: rgba(0, 0, 0, 0.72);
                border: 1px solid rgba(255, 199, 44, 0.45);
                color: #ffffff;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                transition: background 0.2s, transform 0.2s, border-color 0.2s;
            }
            .store-modal-close:hover {
                background: #DA291C;
                border-color: #DA291C;
                transform: scale(1.06);
            }
            .store-modal-body {
                padding: 0 1.5rem 1.6rem;
                margin-top: -1.4rem;
                position: relative;
                z-index: 2;
            }
            .store-modal-tag {
                display: inline-block;
                font-size: 0.7rem;
                font-weight: 800;
                letter-spacing: 0.1em;
                text-transform: uppercase;
                color: #FFC72C;
                background: rgba(255, 199, 44, 0.12);
                border: 1px solid rgba(255, 199, 44, 0.3);
                padding: 0.25rem 0.65rem;
                border-radius: 999px;
                margin-bottom: 0.55rem;
            }
            .store-modal-title {
                margin: 0 0 0.9rem;
                font-family: var(--ff-heading, sans-serif);
                display: flex;
                flex-direction: column;
                gap: 0.15rem;
            }
            .store-modal-city {
                font-size: 1.65rem;
                font-weight: 800;
                color: #ffffff;
                line-height: 1.15;
            }
            .store-modal-cross {
                font-size: 1.02rem;
                font-weight: 700;
                color: #FFC72C;
                letter-spacing: 0.02em;
            }
            .store-modal-info-list {
                display: flex;
                flex-direction: column;
                gap: 0.6rem;
                margin-bottom: 1rem;
            }
            .store-modal-info-item {
                display: flex;
                align-items: center;
                gap: 0.65rem;
                font-size: 0.95rem;
                color: rgba(255, 255, 255, 0.9);
            }
            .store-modal-info-item svg {
                flex-shrink: 0;
                stroke: #FFC72C;
            }
            .store-modal-info-item a {
                color: #FFC72C;
                font-weight: 700;
                text-decoration: none;
            }
            .store-modal-info-item a:hover {
                text-decoration: underline;
                color: #ffffff;
            }
            .store-modal-schedule {
                background: rgba(0, 0, 0, 0.52);
                border: 1px solid rgba(255, 199, 44, 0.22);
                border-radius: 12px;
                padding: 0.85rem 1.05rem;
                margin: 0.85rem 0 1.25rem;
                display: flex;
                flex-direction: column;
                gap: 0.45rem;
            }
            .store-modal-schedule-header {
                display: flex;
                align-items: center;
                gap: 0.45rem;
                font-size: 0.73rem;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.08em;
                color: #FFC72C;
                padding-bottom: 0.4rem;
                border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            }
            .store-modal-schedule-header svg {
                stroke: #FFC72C;
                flex-shrink: 0;
            }
            .store-modal-schedule-rows {
                display: flex;
                flex-direction: column;
                gap: 0.35rem;
            }
            .store-modal-schedule-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                font-size: 0.88rem;
                line-height: 1.35;
                gap: 0.75rem;
            }
            .store-modal-schedule-day {
                color: rgba(255, 255, 255, 0.84);
                font-weight: 500;
            }
            .store-modal-schedule-time {
                color: #ffffff;
                font-weight: 700;
                font-variant-numeric: tabular-nums;
                text-align: right;
                white-space: nowrap;
            }
            .store-modal-schedule-row.is-highlight .store-modal-schedule-time {
                color: #FFC72C;
            }
            .store-modal-actions {
                display: flex;
                flex-direction: column;
                gap: 0.65rem;
            }
            .store-modal-btn-order {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 0.5rem;
                width: 100%;
                padding: 0.9rem 1.2rem;
                background: #DA291C;
                color: #ffffff;
                font-weight: 800;
                font-size: 0.95rem;
                text-transform: uppercase;
                letter-spacing: 0.04em;
                border-radius: 10px;
                text-decoration: none;
                transition: background 0.2s, transform 0.15s;
            }
            .store-modal-btn-order:hover {
                background: #b91c1c;
                transform: translateY(-1px);
            }
            .store-modal-btn-directions {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 0.5rem;
                width: 100%;
                padding: 0.8rem 1.2rem;
                background: rgba(255, 255, 255, 0.06);
                border: 1px solid rgba(255, 255, 255, 0.25);
                color: #ffffff;
                font-weight: 700;
                font-size: 0.9rem;
                border-radius: 10px;
                text-decoration: none;
                transition: border-color 0.2s, color 0.2s, background 0.2s;
            }
            .store-modal-btn-directions:hover {
                border-color: #FFC72C;
                color: #FFC72C;
                background: rgba(255, 199, 44, 0.08);
            }
        `;
        document.head.appendChild(styleEl);

        overlay = document.createElement('div');
        overlay.id = 'store-details-modal-overlay';
        overlay.className = 'store-details-modal-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'store-modal-title');
        overlay.innerHTML = `<div class="store-details-modal" id="store-details-modal-content"></div>`;
        document.body.appendChild(overlay);

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeStoreDetailsModal();
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && overlay.classList.contains('is-open')) {
                closeStoreDetailsModal();
            }
        });

        return overlay;
    };

    const renderStoreDetailsModalContent = (slug) => {
        const meta = (slug && Object.prototype.hasOwnProperty.call(storeCatalogBySlug, slug)) ? storeCatalogBySlug[slug] : null;
        if (!meta) return false;
        const loc = gavilanLocations.find(l => l.code === meta.code);
        if (!loc) return false;

        const isEs = currentLang === 'es';
        const phoneE164 = `+1${loc.phone.replace(/\D/g, '')}`;
        const dirUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(loc.address)}`;
        const orderUrl = buildStorefrontOrderUrl(loc.order, currentOrderMode);
        const localizedParts = getLocalizedStoreParts(loc, currentLang);
        const liveStatus = getStoreLiveStatusLA(loc.slug, currentLang);
        const tagText = isEs ? 'Tacos Gavilan · Detalles de Sucursal' : 'Tacos Gavilan · Store Details';
        const hoursTitle = isEs ? 'Horarios' : 'Hours';
        const orderBtnText = getOrderCtaLabel(currentOrderMode, currentLang);
        const pickupLabel = isEs ? 'Para Recoger' : 'Pickup';
        const deliveryLabel = isEs ? 'A Domicilio' : 'Delivery';
        const dirBtnText = isEs ? 'Cómo llegar en Google Maps' : 'Get Directions in Google Maps';
        const closeLabel = isEs ? 'Cerrar detalles de sucursal' : 'Close store details';
        const livePillHtml = liveStatus
            ? `<span class="tg-live-status-pill ${liveStatus.isOpen ? 'is-open' : 'is-closed'}"><span class="tg-live-status-dot" aria-hidden="true"></span><span>${liveStatus.label}</span></span>`
            : '';

        const modalHoliday = window.__tgHolidayEngine
            ? window.__tgHolidayEngine.getStoreHolidayInfo(slug, currentLang)
            : null;
        const modalHolidayHtml = modalHoliday && window.__tgHolidayEngine
            ? window.__tgHolidayEngine.renderScheduleRowHtml(modalHoliday)
            : '';
        const scheduleNoteHtml = (meta.noteEn || meta.noteEs)
            ? `<div style="margin-top:0.5rem;padding-top:0.45rem;border-top:1px solid rgba(255,255,255,0.08);font-size:0.78rem;line-height:1.4;color:rgba(255,255,255,0.75);">${isEs ? (meta.noteEs || meta.noteEn) : (meta.noteEn || meta.noteEs)}</div>`
            : '';
        const scheduleRowsHtml = modalHolidayHtml + meta.rows.map(r => `
            <div class="store-modal-schedule-row${r.highlight ? ' is-highlight' : ''}">
                <span class="store-modal-schedule-day">${isEs ? r.dayEs : r.dayEn}</span>
                <span class="store-modal-schedule-time">${r.time}</span>
            </div>
        `).join('') + scheduleNoteHtml;

        const container = document.getElementById('store-details-modal-content');
        if (!container) return false;

        container.innerHTML = `
            <div class="store-modal-banner">
                <img src="${meta.thumb}" alt="Tacos Gavilan ${loc.name}" loading="eager">
                <button type="button" class="store-modal-close" id="store-details-modal-close" aria-label="${closeLabel}">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
            </div>
            <div class="store-modal-body">
                <span class="store-modal-tag">${tagText}</span>
                <h2 class="store-modal-title" id="store-modal-title">
                    <span class="store-modal-city">${localizedParts.city}</span>
                    <span class="store-modal-cross">${localizedParts.cross}</span>
                </h2>
                <div class="store-modal-mode-wrap">
                    ${livePillHtml}
                    <div class="tg-fulfillment-toggle" role="radiogroup" aria-label="${isEs ? 'Modalidad de pedido' : 'Order type'}">
                        <button type="button" class="tg-mode-btn ${currentOrderMode === 'pickup' ? 'is-active' : ''}" data-tg-mode="pickup" role="radio" aria-checked="${currentOrderMode === 'pickup'}">${pickupLabel}</button>
                        <button type="button" class="tg-mode-btn ${currentOrderMode === 'delivery' ? 'is-active' : ''}" data-tg-mode="delivery" role="radio" aria-checked="${currentOrderMode === 'delivery'}">${deliveryLabel}</button>
                    </div>
                </div>
                <div class="store-modal-info-list">
                    <div class="store-modal-info-item">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                        <span>${loc.address}</span>
                    </div>
                    <div class="store-modal-info-item">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
                        <a href="tel:${phoneE164}">${loc.phone}</a>
                    </div>
                </div>
                <div class="store-modal-schedule">
                    <div class="store-modal-schedule-header">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                        <span>${hoursTitle}</span>
                    </div>
                    <div class="store-modal-schedule-rows">
                        ${scheduleRowsHtml}
                    </div>
                </div>
                <div class="store-modal-actions">
                    <a href="${orderUrl}" target="_blank" rel="noopener noreferrer" class="store-modal-btn-order" data-tg-store-slug="${loc.slug}">${orderBtnText}</a>
                    <a href="${dirUrl}" target="_blank" rel="noopener noreferrer" class="store-modal-btn-directions">${dirBtnText}</a>
                </div>
            </div>
        `;

        const closeBtn = document.getElementById('store-details-modal-close');
        if (closeBtn) closeBtn.addEventListener('click', closeStoreDetailsModal);
        return true;
    };

    const openStoreDetailsModal = (slug) => {
        if (!slug || !Object.prototype.hasOwnProperty.call(storeCatalogBySlug, slug)) return;
        activeStoreSlug = slug;
        const overlay = ensureStoreDetailsModalDom();
        if (!renderStoreDetailsModalContent(slug)) return;

        overlay.style.display = 'flex';
        overlay.offsetHeight;
        overlay.classList.add('is-open');
        document.body.style.overflow = 'hidden';
        if (typeof updateStickyBar === 'function') updateStickyBar();
        trapFocus(overlay);
    };

    const closeStoreDetailsModal = () => {
        const overlay = document.getElementById('store-details-modal-overlay');
        if (!overlay || !overlay.classList.contains('is-open')) return;
        overlay.classList.remove('is-open');
        activeStoreSlug = null;

        // Clean ?store= from URL if present so refreshing doesn't re-trigger
        try {
            const url = new URL(window.location.href);
            if (url.searchParams.has('store')) {
                url.searchParams.delete('store');
                window.history.replaceState({}, '', url.pathname + url.search + url.hash);
            }
        } catch (e) {}

        setTimeout(() => {
            overlay.style.display = 'none';
            document.body.style.overflow = '';
            if (typeof updateStickyBar === 'function') updateStickyBar();
        }, 250);
        releaseFocus();
    };

    // Intercept clicks on any store details link (/locations/{slug}/ or ./{slug}/)
    document.addEventListener('click', (e) => {
        const link = e.target.closest('a');
        if (!link) return;
        const rawHref = link.getAttribute('href') || '';
        // Match /locations/{slug}/ or ./{slug}/
        const match = rawHref.match(/(?:^\/locations\/|^\.\/)([a-z0-9-]+)\/?$/i);
        if (match && Object.prototype.hasOwnProperty.call(storeCatalogBySlug, match[1])) {
            e.preventDefault();
            openStoreDetailsModal(match[1]);
        }
    });

    // Re-render modal content live if language is toggled while modal is open
    if (langToggleBtn) {
        langToggleBtn.addEventListener('click', () => {
            if (activeStoreSlug) {
                renderStoreDetailsModalContent(activeStoreSlug);
            }
        });
    }

    // Auto-open modal if URL has ?store={slug}
    const initialStoreSlug = new URLSearchParams(window.location.search).get('store');
    if (initialStoreSlug && Object.prototype.hasOwnProperty.call(storeCatalogBySlug, initialStoreSlug)) {
        openStoreDetailsModal(initialStoreSlug);
    }

    /* ==========================================================
       19. AUTOMATIC MONTHLY STORE RANKING ENGINE (VENTAS SYNC)
       ========================================================== */
    const STORE_RANKING_STORAGE_KEY = 'tg_store_ranking_v1';

    const reorderContainerBySlug = (container, itemSelector, rankMap) => {
        if (!container) return false;
        const items = Array.from(container.querySelectorAll(itemSelector));
        if (items.length < 2) return false;

        const sorted = items.slice().sort((a, b) => {
            const slugA = a.getAttribute('data-store') || '';
            const slugB = b.getAttribute('data-store') || '';
            const rankA = Object.prototype.hasOwnProperty.call(rankMap, slugA) ? rankMap[slugA] : 999;
            const rankB = Object.prototype.hasOwnProperty.call(rankMap, slugB) ? rankMap[slugB] : 999;
            return rankA - rankB;
        });

        let changed = false;
        for (let i = 0; i < items.length; i++) {
            if (items[i] !== sorted[i]) {
                changed = true;
                break;
            }
        }
        if (!changed) return false;

        sorted.forEach((node) => container.appendChild(node));
        return true;
    };

    const reorderSelectOptionsBySlug = (selectEl, rankMap) => {
        if (!selectEl) return false;
        const currentValue = selectEl.value;
        const storeOptions = Array.from(selectEl.querySelectorAll('option[data-store]'));
        if (storeOptions.length < 2) return false;

        const sorted = storeOptions.slice().sort((a, b) => {
            const slugA = a.getAttribute('data-store') || '';
            const slugB = b.getAttribute('data-store') || '';
            const rankA = Object.prototype.hasOwnProperty.call(rankMap, slugA) ? rankMap[slugA] : 999;
            const rankB = Object.prototype.hasOwnProperty.call(rankMap, slugB) ? rankMap[slugB] : 999;
            return rankA - rankB;
        });

        let changed = false;
        for (let i = 0; i < storeOptions.length; i++) {
            if (storeOptions[i] !== sorted[i]) {
                changed = true;
                break;
            }
        }
        if (!changed) return false;

        sorted.forEach((opt) => selectEl.appendChild(opt));
        selectEl.value = currentValue;
        return true;
    };

    const applyStoreOrderToDom = (orderedSlugs) => {
        if (!Array.isArray(orderedSlugs) || orderedSlugs.length === 0) return false;
        if (userSortedByDistance) return false;

        const rankMap = {};
        orderedSlugs.forEach((slug, idx) => {
            if (typeof slug === 'string' && slug.trim()) {
                rankMap[slug.trim()] = idx;
            }
        });

        // 1. Homepage Locations Grid (#locations-grid > .location-card[data-store])
        const homeGrid = document.getElementById('locations-grid');
        reorderContainerBySlug(homeGrid, '.location-card[data-store]', rankMap);

        // 2. Locations Directory Page (#locations-list > .store-card[data-store])
        const directoryList = document.getElementById('locations-list');
        reorderContainerBySlug(directoryList, '.store-card[data-store]', rankMap);

        // 3. Store Dropdowns (#store on Homepage & #contact-store on Contact Page)
        reorderSelectOptionsBySlug(document.getElementById('store'), rankMap);
        reorderSelectOptionsBySlug(document.getElementById('contact-store'), rankMap);

        // 4. In-Memory gavilanLocations & Map Fallback List
        if (Array.isArray(gavilanLocations) && gavilanLocations.length > 1) {
            gavilanLocations.sort((a, b) => {
                const rankA = Object.prototype.hasOwnProperty.call(rankMap, a.slug) ? rankMap[a.slug] : 999;
                const rankB = Object.prototype.hasOwnProperty.call(rankMap, b.slug) ? rankMap[b.slug] : 999;
                return rankA - rankB;
            });
            const mapContainer = document.getElementById('gavilan-map');
            if (mapContainer && mapContainer.querySelector('.map-fallback-card')) {
                renderMapFallback();
            }
        }

        return true;
    };

    // Expose helper for diagnostics and automated runtime verification
    window.__tgApplyStoreRanking = applyStoreOrderToDom;

    const initLiveStoreRanking = async () => {
        // Only run network sync if the current page actually displays store locations or store selectors
        const hasStoreElements = Boolean(
            document.getElementById('locations-grid') ||
            document.getElementById('locations-list') ||
            document.getElementById('store') ||
            document.getElementById('contact-store') ||
            document.getElementById('gavilan-map')
        );
        if (!hasStoreElements) return;

        // 1. Instant Stale-While-Revalidate pass from localStorage
        try {
            const cachedRaw = safeStorage.getItem(STORE_RANKING_STORAGE_KEY);
            if (cachedRaw) {
                const cached = JSON.parse(cachedRaw);
                if (cached && Array.isArray(cached.order) && cached.order.length >= 14) {
                    applyStoreOrderToDom(cached.order);
                }
            }
        } catch (_) {}

        // 2. Live background fetch from /api/store-ranking/ (synced with VENTAS module)
        try {
            const isLocalHost = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
            let res = await fetch('/api/store-ranking/', {
                method: 'GET',
                headers: { 'Accept': 'application/json' }
            }).catch(() => null);

            if ((!res || !res.ok) && isLocalHost) {
                res = await fetch('https://tacosgavilan.com/api/store-ranking/', {
                    method: 'GET',
                    headers: { 'Accept': 'application/json' }
                }).catch(() => null);
            }

            if (!res || !res.ok) return;
            const data = await res.json();
            if (data && data.ok && Array.isArray(data.order) && data.order.length >= 14) {
                applyStoreOrderToDom(data.order);
                safeStorage.setItem(STORE_RANKING_STORAGE_KEY, JSON.stringify({
                    order: data.order,
                    window: data.window || null,
                    ts: Date.now()
                }));
            }
        } catch (_) {
            // Silently preserve static baseline order if offline
        }
    };

    initLiveStoreRanking();

    /* ==========================================================
       20. BRANDED ORDER ONLINE EXPERIENCE (15-STORE MODAL,
           PICKUP / DELIVERY TOGGLE, GPS SORT & LIVE LA HOURS)
       ========================================================== */
    const getStoreBaseOrderUrlBySlug = (slug) => {
        const found = gavilanLocations.find(l => l.slug === slug);
        return found ? found.order : null;
    };

    const requestCustomerCoordsInRam = async () => {
        const tryGeo = (opts) => new Promise((resolve, reject) => {
            if (!navigator.geolocation) {
                reject(new Error('Geolocation unavailable'));
                return;
            }
            navigator.geolocation.getCurrentPosition(
                (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, source: 'gps' }),
                reject,
                opts
            );
        });

        try {
            return await tryGeo({ enableHighAccuracy: false, timeout: 6000, maximumAge: 180000 });
        } catch (_) {
            try {
                const ctrl = new AbortController();
                const tid = setTimeout(() => ctrl.abort(), 3500);
                const r = await fetch('/api/geo/', {
                    method: 'GET',
                    credentials: 'same-origin',
                    signal: ctrl.signal,
                    headers: { 'Accept': 'application/json' }
                });
                clearTimeout(tid);
                if (r.ok) {
                    const d = await r.json();
                    const lat = parseFloat(d && d.lat);
                    const lng = parseFloat(d && d.lng);
                    if (d && d.ok === true && Number.isFinite(lat) && Number.isFinite(lng)) {
                        return { lat, lng, source: 'ip' };
                    }
                }
            } catch (_) {}
            return null;
        }
    };

    const applyDistanceSortingToStores = (coords) => {
        if (!coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) return null;
        lastUserCoords = coords;
        userSortedByDistance = true;

        let nearestLoc = null;
        let minDist = Infinity;
        gavilanLocations.forEach(loc => {
            const dist = haversineMiles(coords.lat, coords.lng, loc.lat, loc.lng);
            loc._lastDistance = dist;
            loc._isNearest = false;
            if (dist < minDist) {
                minDist = dist;
                nearestLoc = loc;
            }
        });
        if (nearestLoc) nearestLoc._isNearest = true;

        gavilanLocations.sort((a, b) => (a._lastDistance ?? 999) - (b._lastDistance ?? 999));

        const rankMap = {};
        gavilanLocations.forEach((loc, idx) => {
            rankMap[loc.slug] = idx;
        });

        reorderContainerBySlug(document.getElementById('locations-grid'), '.location-card[data-store]', rankMap);
        reorderContainerBySlug(document.getElementById('locations-list'), '.store-card[data-store]', rankMap);
        reorderSelectOptionsBySlug(document.getElementById('store'), rankMap);
        reorderSelectOptionsBySlug(document.getElementById('contact-store'), rankMap);

        return nearestLoc;
    };

    const mountInlineLocationControls = (gridEl) => {
        if (!gridEl || gridEl.previousElementSibling?.classList.contains('tg-order-controls-bar')) return;
        const bar = document.createElement('div');
        bar.className = 'tg-order-controls-bar';
        bar.setAttribute('data-tg-order-bar', 'true');
        bar.innerHTML = `
            <div class="tg-fulfillment-toggle" role="radiogroup" aria-label="Order Type">
                <button type="button" class="tg-mode-btn" data-tg-mode="pickup" role="radio" aria-checked="true">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>
                    <span data-tg-mode-label="pickup">Pickup</span>
                </button>
                <button type="button" class="tg-mode-btn" data-tg-mode="delivery" role="radio" aria-checked="false">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>
                    <span data-tg-mode-label="delivery">Delivery</span>
                </button>
            </div>
            <button type="button" class="tg-locate-stores-btn" data-tg-locate-stores="true">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>
                <span data-tg-locate-label="true">Nearest Location</span>
            </button>
            <div class="tg-order-controls-status" data-tg-geo-status="true" role="status" aria-live="polite"></div>
        `;
        gridEl.parentNode.insertBefore(bar, gridEl);
    };

    const ensureOrderOnlineModalDom = () => {
        let overlay = document.getElementById('tg-order-modal-overlay');
        if (overlay) return overlay;

        overlay = document.createElement('div');
        overlay.id = 'tg-order-modal-overlay';
        overlay.className = 'tg-order-modal-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'tg-order-modal-title');
        overlay.innerHTML = `
            <div class="tg-order-modal">
                <div class="tg-order-modal-header">
                    <div class="tg-order-modal-heading-wrap">
                        <span class="tg-order-modal-kicker" id="tg-order-modal-kicker">TACOS GAVILAN · 15 LOCATIONS</span>
                        <h2 class="tg-order-modal-title" id="tg-order-modal-title">Order Online</h2>
                        <p class="tg-order-modal-subtitle" id="tg-order-modal-subtitle">Choose Pickup or Delivery and select your restaurant.</p>
                    </div>
                    <button type="button" class="tg-order-modal-close" id="tg-order-modal-close" aria-label="Close order dialog">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                </div>
                <div class="tg-order-modal-toolbar">
                    <div class="tg-order-modal-toolbar-row">
                        <div class="tg-fulfillment-toggle" role="radiogroup" aria-label="Order Type">
                            <button type="button" class="tg-mode-btn" data-tg-mode="pickup" role="radio" aria-checked="true">
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>
                                <span data-tg-mode-label="pickup">Pickup</span>
                            </button>
                            <button type="button" class="tg-mode-btn" data-tg-mode="delivery" role="radio" aria-checked="false">
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>
                                <span data-tg-mode-label="delivery">Delivery</span>
                            </button>
                        </div>
                        <button type="button" class="tg-locate-stores-btn" data-tg-locate-stores="true">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>
                            <span data-tg-locate-label="true">Nearest Location</span>
                        </button>
                    </div>
                    <div class="tg-order-modal-search-wrap">
                        <svg class="tg-order-modal-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                        <input type="search" id="tg-order-modal-search" class="tg-order-modal-search" autocomplete="off" placeholder="Search by city, cross streets, or ZIP..." aria-label="Search locations">
                    </div>
                    <div class="tg-order-modal-geo-status" data-tg-geo-status="true" role="status" aria-live="polite"></div>
                </div>
                <div class="tg-order-modal-list" id="tg-order-modal-list"></div>
            </div>
        `;
        document.body.appendChild(overlay);

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeOrderOnlineModal();
        });

        const closeBtn = document.getElementById('tg-order-modal-close');
        if (closeBtn) closeBtn.addEventListener('click', closeOrderOnlineModal);

        const searchInput = document.getElementById('tg-order-modal-search');
        if (searchInput) {
            searchInput.addEventListener('input', () => renderOrderOnlineModalList());
        }

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && overlay.classList.contains('is-open')) {
                closeOrderOnlineModal();
            }
        });

        return overlay;
    };

    const renderOrderOnlineModalList = () => {
        const listEl = document.getElementById('tg-order-modal-list');
        if (!listEl) return;

        const isEs = currentLang === 'es';
        const searchInput = document.getElementById('tg-order-modal-search');
        const q = (searchInput ? searchInput.value : '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

        const filtered = gavilanLocations.filter(loc => {
            if (!q) return true;
            const parts = getLocalizedStoreParts(loc, currentLang);
            const haystack = [loc.city, loc.crossStreets, loc.name, loc.address, parts.city, parts.cross, parts.full]
                .join(' ')
                .toLowerCase()
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '');
            return haystack.includes(q);
        });

        if (filtered.length === 0) {
            listEl.innerHTML = `<div class="tg-order-modal-empty">${isEs ? 'No encontramos sucursales con esa búsqueda.' : 'No locations match your search.'}</div>`;
            return;
        }

        const ctaLabel = getOrderCtaLabel(currentOrderMode, currentLang);
        listEl.innerHTML = filtered.map(loc => {
            const parts = getLocalizedStoreParts(loc, currentLang);
            const liveStatus = getStoreLiveStatusLA(loc.slug, currentLang);
            const orderUrl = buildStorefrontOrderUrl(loc.order, currentOrderMode);
            const phoneE164 = '+1' + String(loc.phone || '').replace(/\D/g, '');
            const hasDist = Number.isFinite(loc._lastDistance);
            const isNearest = Boolean(loc._isNearest && hasDist);

            const statusPill = liveStatus
                ? `<span class="tg-live-status-pill ${liveStatus.isOpen ? 'is-open' : 'is-closed'}"><span class="tg-live-status-dot" aria-hidden="true"></span><span>${liveStatus.label}</span></span>`
                : '';

            const distPill = hasDist
                ? `<span class="tg-distance-pill ${isNearest ? 'is-nearest' : ''}">${isNearest ? (isEs ? 'MÁS CERCANA · ' : 'NEAREST · ') : ''}${loc._lastDistance.toFixed(1)} mi</span>`
                : '';

            return `
                <div class="tg-order-store-row ${isNearest ? 'is-nearest' : ''}" data-store="${loc.slug}">
                    <div class="tg-order-store-info">
                        <h3 class="tg-order-store-name">
                            ${parts.city}
                            <span class="tg-order-store-cross"> · ${parts.cross}</span>
                        </h3>
                        <div class="tg-card-status-row" style="margin:0.15rem 0 0.25rem;">
                            ${statusPill}
                            ${distPill}
                        </div>
                        <div class="tg-order-store-meta">
                            ${loc.address} · <a href="tel:${phoneE164}">${loc.phone}</a>
                        </div>
                    </div>
                    <a href="${orderUrl}" target="_blank" rel="noopener noreferrer" class="tg-order-store-cta" data-tg-store-slug="${loc.slug}">
                        <span>${ctaLabel}</span>
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
                    </a>
                </div>
            `;
        }).join('');
    };

    const openOrderOnlineModal = () => {
        const overlay = ensureOrderOnlineModalDom();
        if (typeof syncOrderExperienceUI === 'function') syncOrderExperienceUI();
        overlay.style.display = 'flex';
        overlay.offsetHeight;
        overlay.classList.add('is-open');
        document.body.style.overflow = 'hidden';
        if (typeof updateStickyBar === 'function') updateStickyBar();
        trapFocus(overlay);
    };

    const closeOrderOnlineModal = () => {
        const overlay = document.getElementById('tg-order-modal-overlay');
        if (!overlay || !overlay.classList.contains('is-open')) return;
        overlay.classList.remove('is-open');
        setTimeout(() => {
            overlay.style.display = 'none';
            document.body.style.overflow = '';
            if (typeof updateStickyBar === 'function') updateStickyBar();
        }, 240);
        releaseFocus();
    };

    syncOrderExperienceUI = () => {
        const isEs = currentLang === 'es';
        const pickupText = isEs ? 'Para Recoger' : 'Pickup';
        const deliveryText = isEs ? 'A Domicilio' : 'Delivery';
        const nearestBtnText = isEs ? 'Sucursal Más Cercana' : 'Nearest Location';
        const ctaLabel = getOrderCtaLabel(currentOrderMode, currentLang);

        // 1. Update all Pickup / Delivery toggle buttons across page & modals
        document.querySelectorAll('.tg-mode-btn[data-tg-mode]').forEach(btn => {
            const btnMode = btn.getAttribute('data-tg-mode');
            const active = btnMode === currentOrderMode;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-checked', active ? 'true' : 'false');
            const labelEl = btn.querySelector('[data-tg-mode-label]');
            if (labelEl) {
                labelEl.textContent = btnMode === 'delivery' ? deliveryText : pickupText;
            }
        });

        // 2. Update Locate Nearest buttons
        document.querySelectorAll('.tg-locate-stores-btn').forEach(btn => {
            btn.classList.toggle('is-active', userSortedByDistance);
            const labelEl = btn.querySelector('[data-tg-locate-label]');
            if (labelEl && !btn.disabled) {
                labelEl.textContent = nearestBtnText;
            }
        });

        // 3. Update Order Online modal static header/placeholder copy
        const kickerEl = document.getElementById('tg-order-modal-kicker');
        const titleEl = document.getElementById('tg-order-modal-title');
        const subEl = document.getElementById('tg-order-modal-subtitle');
        const searchEl = document.getElementById('tg-order-modal-search');
        const closeEl = document.getElementById('tg-order-modal-close');
        if (kickerEl) kickerEl.textContent = isEs ? 'TACOS GAVILAN · 15 SUCURSALES' : 'TACOS GAVILAN · 15 LOCATIONS';
        if (titleEl) titleEl.textContent = isEs ? 'Ordenar en Línea' : 'Order Online';
        if (subEl) subEl.textContent = isEs ? 'Elige Para Recoger o A Domicilio y selecciona tu sucursal.' : 'Choose Pickup or Delivery and select your restaurant.';
        if (searchEl) {
            searchEl.placeholder = isEs ? 'Buscar por ciudad, entrecalles o código postal...' : 'Search by city, cross streets, or ZIP...';
            searchEl.setAttribute('aria-label', isEs ? 'Buscar sucursales' : 'Search locations');
        }
        if (closeEl) closeEl.setAttribute('aria-label', isEs ? 'Cerrar selector de pedidos' : 'Close order dialog');

        // 4. Update all static location cards (.location-card & .store-card) with live Open/Closed status, distance pills & dynamic order URLs
        document.querySelectorAll('.location-card[data-store], .store-card[data-store]').forEach(card => {
            const slug = card.getAttribute('data-store');
            const baseOrder = getStoreBaseOrderUrlBySlug(slug);
            const loc = gavilanLocations.find(l => l.slug === slug);
            if (!slug || !baseOrder) return;

            // Update card Order Online <a> link & label
            const orderLink = card.querySelector('a.btn-location-order, a.btn-store-order, a[href*="order.online/store/"]');
            if (orderLink) {
                orderLink.href = buildStorefrontOrderUrl(baseOrder, currentOrderMode);
                const innerSpan = orderLink.querySelector('span');
                if (innerSpan) innerSpan.textContent = ctaLabel;
                else orderLink.textContent = ctaLabel;
            }

            // Inject or update live status + distance row
            const liveStatus = getStoreLiveStatusLA(slug, currentLang);
            const hasDist = loc && Number.isFinite(loc._lastDistance);
            const isNearest = Boolean(loc && loc._isNearest && hasDist);
            let statusRow = card.querySelector('.tg-card-status-row');
            if (!statusRow) {
                statusRow = document.createElement('div');
                statusRow.className = 'tg-card-status-row';
                const heading = card.querySelector('.location-name, .store-card-name');
                if (heading && heading.parentNode) {
                    heading.parentNode.insertBefore(statusRow, heading.nextSibling);
                }
            }
            if (statusRow) {
                const statusHtml = liveStatus
                    ? `<span class="tg-live-status-pill ${liveStatus.isOpen ? 'is-open' : 'is-closed'}"><span class="tg-live-status-dot" aria-hidden="true"></span><span>${liveStatus.label}</span></span>`
                    : '';
                const distHtml = hasDist
                    ? `<span class="tg-distance-pill ${isNearest ? 'is-nearest' : ''}">${isNearest ? (isEs ? 'MÁS CERCANA · ' : 'NEAREST · ') : ''}${loc._lastDistance.toFixed(1)} mi</span>`
                    : '';
                statusRow.innerHTML = statusHtml + distHtml;
            }
        });

        // 5. Update active Map popup / Map fallback / Store Details Modal / Order Online Modal
        if (window._gavilanInfoWindow && window._activeGavilanMarker && window._activeGavilanMarker._gavilanData) {
            const loc = window._activeGavilanMarker._gavilanData;
            window._gavilanInfoWindow.setContent(buildPopupContent(loc, loc._lastDistance || null));
        }
        if (document.querySelector('.map-fallback-card')) {
            renderMapFallback();
        }
        if (activeStoreSlug) {
            renderStoreDetailsModalContent(activeStoreSlug);
        }
        renderOrderOnlineModalList();
    };

    // Global click delegation for Pickup/Delivery toggle, Nearest Location GPS sort, and Corporate Order CTAs
    document.addEventListener('click', async (e) => {
        const modeBtn = e.target.closest('.tg-mode-btn[data-tg-mode]');
        if (modeBtn) {
            e.preventDefault();
            setOrderFulfillmentMode(modeBtn.getAttribute('data-tg-mode'));
            return;
        }

        const locateBtn = e.target.closest('.tg-locate-stores-btn[data-tg-locate-stores]');
        if (locateBtn) {
            e.preventDefault();
            const isEs = currentLang === 'es';
            const allLocateBtns = document.querySelectorAll('.tg-locate-stores-btn');
            const allStatusEls = document.querySelectorAll('[data-tg-geo-status]');
            allLocateBtns.forEach(b => {
                b.disabled = true;
                const sp = b.querySelector('[data-tg-locate-label]');
                if (sp) sp.textContent = isEs ? 'Ubicando...' : 'Locating...';
            });

            const coords = await requestCustomerCoordsInRam();
            allLocateBtns.forEach(b => { b.disabled = false; });

            if (coords) {
                const nearest = applyDistanceSortingToStores(coords);
                if (nearest) {
                    const parts = getLocalizedStoreParts(nearest, currentLang);
                    const msg = isEs
                        ? `Más cercana: ${parts.full} (${nearest._lastDistance.toFixed(1)} mi)`
                        : `Nearest: ${parts.full} (${nearest._lastDistance.toFixed(1)} mi)`;
                    allStatusEls.forEach(el => { el.textContent = msg; });
                }
            } else {
                const errMsg = isEs
                    ? 'Ubicación no disponible — elige cualquier sucursal abajo.'
                    : 'Location unavailable — select any restaurant below.';
                allStatusEls.forEach(el => { el.textContent = errMsg; });
            }
            syncOrderExperienceUI();
            return;
        }

        // Intercept corporate business order CTAs (excluding legal disclosures) to open our branded 15-store selector
        const bizLink = e.target.closest('a[href*="order.online/business/-137616"]');
        if (bizLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
            if (bizLink.closest('.privacy-modal-body, .legal-page, .privacy-section')) return;
            e.preventDefault();
            // Close mobile nav drawer or lightbox cleanly before opening Order modal
            if (typeof closeLightbox === 'function') {
                const lb = document.getElementById('lightbox-modal-overlay');
                if (lb && lb.classList.contains('is-open')) closeLightbox();
            }
            openOrderOnlineModal();
        }
    });

    // Mount inline controls above homepage #locations-grid and /locations/ #locations-list
    mountInlineLocationControls(document.getElementById('locations-grid'));
    mountInlineLocationControls(document.getElementById('locations-list'));
    syncOrderExperienceUI();

    // Refresh live Open/Closed badges every 60 seconds
    setInterval(() => {
        if (!document.hidden) syncOrderExperienceUI();
    }, 60000);

    // Expose pure engine helpers for verification & diagnostics
    window.__tgOrderEngine = {
        buildStorefrontOrderUrl,
        getLocalizedStoreParts,
        getStoreLiveStatusLA,
        haversineMiles,
        getFulfillmentMode: () => currentOrderMode,
        setFulfillmentMode: setOrderFulfillmentMode,
        openOrderOnlineModal,
        locations: gavilanLocations
    };

    /* ==========================================================
       20. OFFICIAL HOLIDAY HOURS LIVE NOTICE & SCHEDULE ENGINE
       Perpetual 7 official Tacos Gavilan holidays (America/Los_Angeles).
       Renders ZERO DOM/CSS on normal non-holiday days. On any of the 7
       official holiday dates, displays a dismissible WCAG AA bilingual
       (EN/ES) top banner plus store-specific holiday hours & live status.
       ========================================================== */
    const TG_STORE_WEEKLY_HOURS = {
        'la-central':      { 0:[8,26], 1:[8,26], 2:[8,26], 3:[8,26], 4:[8,27], 5:[8,28], 6:[8,28] },
        'lynwood':         { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,26],5:[10,27],6:[10,27] },
        'la-broadway':     { 0:[8,26], 1:[8,25], 2:[8,25], 3:[8,25], 4:[8,26], 5:[8,28], 6:[8,28] },
        'norwalk':         { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,25],5:[10,27],6:[10,27] },
        'slauson':         { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,25],5:[10,27],6:[10,27] },
        'west-covina':     { 0:[10,25],1:[10,25],2:[10,25],3:[10,25],4:[10,25],5:[10,27],6:[10,27] },
        'rialto':          { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] },
        'south-gate':      { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,27],6:[10,27] },
        'downey':          { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,25],5:[10,27],6:[10,27] },
        'hollywood':       { 0:[9,24], 1:[9,24], 2:[9,24], 3:[9,24], 4:[9,24], 5:[9,27], 6:[9,27] },
        'santa-ana':       { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] },
        'huntington-park': { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,25],5:[10,27],6:[10,27] },
        'la-puente':       { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] },
        'azusa':           { 0:[10,23],1:[10,23],2:[10,23],3:[10,23],4:[10,23],5:[10,24],6:[10,24] },
        'bell':            { 0:[10,24],1:[10,24],2:[10,24],3:[10,24],4:[10,24],5:[10,26],6:[10,26] }
    };
    const TG_DRIVE_THRU_SLUGS = {
        'west-covina': true,
        'la-central': true,
        'la-puente': true,
        'norwalk': true,
        'lynwood': true,
        'south-gate': true
    };

    const tgFormatHour12 = (hour24) => {
        const h = ((hour24 % 24) + 24) % 24;
        if (h === 0) return '12:00 AM';
        if (h === 12) return '12:00 PM';
        return h < 12 ? (h + ':00 AM') : ((h - 12) + ':00 PM');
    };

    const tgShiftDateUTC = (dateStr, deltaDays) => {
        const p = dateStr.split('-').map(Number);
        return new Date(Date.UTC(p[0], p[1] - 1, p[2] + deltaDays, 12, 0, 0)).toISOString().slice(0, 10);
    };

    const tgGetLAParts = (nowDate = new Date()) => {
        const wdMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            weekday: 'short',
            hour: 'numeric',
            minute: 'numeric',
            hour12: false
        }).formatToParts(nowDate);
        const yearStr = parts.find(p => p.type === 'year')?.value || '2026';
        const monthStr = parts.find(p => p.type === 'month')?.value || '01';
        const dayStr = parts.find(p => p.type === 'day')?.value || '01';
        const wdStr = parts.find(p => p.type === 'weekday')?.value || 'Mon';
        const rawHour = Number(parts.find(p => p.type === 'hour')?.value ?? '12');
        const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
        const hour = rawHour === 24 ? 0 : rawHour;
        const dayIdx = Object.prototype.hasOwnProperty.call(wdMap, wdStr) ? wdMap[wdStr] : 1;
        return {
            dateStr: yearStr + '-' + monthStr + '-' + dayStr,
            dayIdx,
            hour,
            minute,
            nowMins: hour * 60 + minute
        };
    };

    const tgGetOfficialHolidayRule = (dateStr) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
        const year = Number(dateStr.slice(0, 4));
        if (!Number.isInteger(year) || year < 2020 || year > 2100) return null;
        // Meeus/Jones/Butcher Gregorian Easter -> Good Friday (-2 days)
        const a = year % 19;
        const b = Math.floor(year / 100);
        const c = year % 100;
        const d = Math.floor(b / 4);
        const e = b % 4;
        const f = Math.floor((b + 8) / 25);
        const g = Math.floor((b - f + 1) / 3);
        const h = (19 * a + b - d - g + 15) % 30;
        const i = Math.floor(c / 4);
        const k = c % 4;
        const l = (32 + 2 * e + 2 * i - h - k) % 7;
        const m = Math.floor((a + 11 * h + 22 * l) / 451);
        const eMonth = Math.floor((h + l - 7 * m + 114) / 31);
        const eDay = ((h + l - 7 * m + 114) % 31) + 1;
        const goodFriday = new Date(Date.UTC(year, eMonth - 1, eDay - 2, 12, 0, 0)).toISOString().slice(0, 10);
        // 4th Thursday of November (Thanksgiving) + Day After (Black Friday)
        const nov1Dow = new Date(Date.UTC(year, 10, 1, 12, 0, 0)).getUTCDay();
        const fourthThuDay = 1 + ((4 - nov1Dow + 7) % 7) + 21;
        const thanksgiving = new Date(Date.UTC(year, 10, fourthThuDay, 12, 0, 0)).toISOString().slice(0, 10);
        const blackFriday = new Date(Date.UTC(year, 10, fourthThuDay + 1, 12, 0, 0)).toISOString().slice(0, 10);

        if (dateStr === year + '-01-01') {
            return { key: 'new_years_day', isClosed: false, openHour: 11, closeHour: null, nameEn: "New Year's Day", nameEs: 'Año Nuevo', shortEn: "New Year's Day", shortEs: 'Año Nuevo' };
        }
        if (dateStr === goodFriday) {
            return { key: 'good_friday', isClosed: true, openHour: null, closeHour: null, nameEn: 'Good Friday', nameEs: 'Viernes Santo', shortEn: 'Good Friday', shortEs: 'Viernes Santo' };
        }
        if (dateStr === thanksgiving) {
            return { key: 'thanksgiving', isClosed: false, openHour: null, closeHour: 16, nameEn: 'Thanksgiving', nameEs: 'Día de Acción de Gracias', shortEn: 'Thanksgiving', shortEs: 'Acción de Gracias' };
        }
        if (dateStr === blackFriday) {
            return { key: 'day_after_thanksgiving', isClosed: false, openHour: 11, closeHour: null, nameEn: 'Holiday Hours', nameEs: 'Horario Festivo', shortEn: 'Holiday Hours', shortEs: 'Horario Especial' };
        }
        if (dateStr === year + '-12-24') {
            return { key: 'christmas_eve', isClosed: false, openHour: null, closeHour: 16, nameEn: 'Christmas Eve', nameEs: 'Nochebuena', shortEn: 'Christmas Eve', shortEs: 'Nochebuena' };
        }
        if (dateStr === year + '-12-25') {
            return { key: 'christmas_day', isClosed: true, openHour: null, closeHour: null, nameEn: 'Christmas Day', nameEs: 'Navidad', shortEn: 'Christmas Day', shortEs: 'Navidad' };
        }
        if (dateStr === year + '-12-31') {
            return { key: 'new_years_eve', isClosed: false, openHour: null, closeHour: 16, nameEn: "New Year's Eve", nameEs: 'Fin de Año', shortEn: "New Year's Eve", shortEs: 'Fin de Año' };
        }
        return null;
    };

    const tgResolveEffectiveWindow = (regWin, dateStr) => {
        const rule = tgGetOfficialHolidayRule(dateStr);
        if (!rule) {
            return { isClosedAllDay: false, openHour: regWin[0], closeHour: regWin[1], isEarlyClose: false, isLateOpen: false, rule: null };
        }
        if (rule.isClosed) {
            return { isClosedAllDay: true, openHour: 0, closeHour: 0, isEarlyClose: false, isLateOpen: false, rule };
        }
        const openHour = rule.openHour != null ? rule.openHour : regWin[0];
        const closeHour = rule.closeHour != null ? rule.closeHour : regWin[1];
        return {
            isClosedAllDay: false,
            openHour,
            closeHour,
            isEarlyClose: rule.closeHour != null && closeHour < regWin[1],
            isLateOpen: rule.openHour != null && openHour > regWin[0],
            rule
        };
    };

    const tgBuildHolidayBannerPayload = (lang, nowDate = new Date()) => {
        const la = tgGetLAParts(nowDate);
        const rule = tgGetOfficialHolidayRule(la.dateStr);
        if (!rule) return null;
        const isEs = lang === 'es';
        const pastEarlyClose = rule.closeHour != null && la.nowMins >= rule.closeHour * 60;

        let badge = isEs ? 'HORARIO FESTIVO' : 'HOLIDAY HOURS';
        let tone = 'gold';
        let messageHtml = '';

        if (rule.isClosed) {
            const prevDateStr = tgShiftDateUTC(la.dateStr, -1);
            const prevDayIdx = (la.dayIdx + 6) % 7;
            let openOvernightCount = 0;
            let latestOvernightClose = 0;
            if (la.nowMins < 6 * 60) {
                Object.keys(TG_STORE_WEEKLY_HOURS).forEach((s) => {
                    const prevEff = tgResolveEffectiveWindow(TG_STORE_WEEKLY_HOURS[s][prevDayIdx], prevDateStr);
                    if (!prevEff.isClosedAllDay && prevEff.closeHour > 24 && la.nowMins < (prevEff.closeHour - 24) * 60) {
                        openOvernightCount += 1;
                        if (prevEff.closeHour > latestOvernightClose) latestOvernightClose = prevEff.closeHour;
                    }
                });
            }
            if (openOvernightCount > 0) {
                const latestStr = tgFormatHour12(latestOvernightClose);
                const hNameEs = rule.key === 'good_friday' ? 'Viernes Santo' : 'Navidad';
                const hNameEn = rule.key === 'good_friday' ? 'Good Friday' : 'Christmas Day';
                badge = isEs ? 'HORARIO FESTIVO' : 'HOLIDAY HOURS';
                tone = 'gold';
                messageHtml = isEs
                    ? ('<strong>' + hNameEs + ':</strong> Algunas sucursales siguen abiertas del turno nocturno hasta las <strong>' + latestStr + '</strong>; después, las 15 sucursales permanecerán <strong>cerradas hoy</strong> y reabrimos mañana en horario regular.')
                    : ('<strong>' + hNameEn + ':</strong> Select locations remain open from last night until <strong>' + latestStr + '</strong>; afterward, all 15 locations are <strong>closed today</strong> and reopen tomorrow at regular hours.');
            } else {
                badge = isEs ? 'CERRADO HOY' : 'CLOSED TODAY';
                tone = 'red';
                if (rule.key === 'good_friday') {
                    messageHtml = isEs
                        ? '<strong>Viernes Santo:</strong> Las 15 sucursales de Tacos Gavilan permanecen <strong>cerradas hoy</strong>. Reabrimos mañana en horario regular.'
                        : '<strong>Good Friday:</strong> All 15 Tacos Gavilan locations are <strong>closed today</strong>. We reopen tomorrow at regular hours.';
                } else {
                    messageHtml = isEs
                        ? '<strong>Navidad:</strong> Las 15 sucursales de Tacos Gavilan permanecen <strong>cerradas hoy</strong>. Reabrimos mañana en horario regular.'
                        : '<strong>Christmas Day:</strong> All 15 Tacos Gavilan locations are <strong>closed today</strong>. We reopen tomorrow at regular hours.';
                }
            }
        } else if (rule.closeHour != null) {
            if (pastEarlyClose) {
                badge = isEs ? 'CERRADO · FESTIVO' : 'CLOSED FOR HOLIDAY';
                tone = 'red';
            }
            if (rule.key === 'thanksgiving') {
                messageHtml = pastEarlyClose
                    ? (isEs
                        ? '<strong>Día de Acción de Gracias:</strong> Las 15 sucursales de Tacos Gavilan cerraron hoy a las <strong>4:00 PM</strong>. Mañana abrimos a las <strong>11:00 AM</strong>.'
                        : '<strong>Thanksgiving:</strong> All 15 Tacos Gavilan locations closed early at <strong>4:00 PM</strong> today. Tomorrow we open at <strong>11:00 AM</strong>.')
                    : (isEs
                        ? '<strong>Horario de Acción de Gracias:</strong> Las 15 sucursales de Tacos Gavilan cierran hoy temprano a las <strong>4:00 PM</strong> (incl. Drive-Thru). Mañana abrimos a las <strong>11:00 AM</strong>.'
                        : '<strong>Thanksgiving Hours:</strong> All 15 Tacos Gavilan locations close early today at <strong>4:00 PM</strong> (incl. Drive-Thru). Tomorrow we open at <strong>11:00 AM</strong>.');
            } else if (rule.key === 'christmas_eve') {
                messageHtml = pastEarlyClose
                    ? (isEs
                        ? '<strong>Nochebuena:</strong> Las 15 sucursales de Tacos Gavilan cerraron hoy a las <strong>4:00 PM</strong>. Mañana cerrado por Navidad.'
                        : '<strong>Christmas Eve:</strong> All 15 Tacos Gavilan locations closed early at <strong>4:00 PM</strong> today. Closed tomorrow for Christmas Day.')
                    : (isEs
                        ? '<strong>Horario de Nochebuena:</strong> Las 15 sucursales de Tacos Gavilan cierran hoy temprano a las <strong>4:00 PM</strong> (incl. Drive-Thru). Mañana cerrado por Navidad.'
                        : '<strong>Christmas Eve Hours:</strong> All 15 Tacos Gavilan locations close early today at <strong>4:00 PM</strong> (incl. Drive-Thru). Closed tomorrow for Christmas Day.');
            } else {
                messageHtml = pastEarlyClose
                    ? (isEs
                        ? '<strong>Fin de Año:</strong> Las 15 sucursales de Tacos Gavilan cerraron hoy a las <strong>4:00 PM</strong>. Mañana (Año Nuevo) abrimos a las <strong>11:00 AM</strong>.'
                        : "<strong>New Year's Eve:</strong> All 15 Tacos Gavilan locations closed early at <strong>4:00 PM</strong> today. Tomorrow (New Year's Day) we open at <strong>11:00 AM</strong>.")
                    : (isEs
                        ? '<strong>Horario de Fin de Año:</strong> Las 15 sucursales de Tacos Gavilan cierran hoy temprano a las <strong>4:00 PM</strong> (incl. Drive-Thru). Mañana (Año Nuevo) abrimos a las <strong>11:00 AM</strong>.'
                        : "<strong>New Year's Eve Hours:</strong> All 15 Tacos Gavilan locations close early today at <strong>4:00 PM</strong> (incl. Drive-Thru). Tomorrow (New Year's Day) we open at <strong>11:00 AM</strong>.");
            }
        } else if (rule.key === 'new_years_day') {
            messageHtml = isEs
                ? '<strong>Horario de Año Nuevo:</strong> Las 15 sucursales de Tacos Gavilan abren hoy a las <strong>11:00 AM</strong> y cierran en su horario regular.'
                : "<strong>New Year's Day Hours:</strong> All 15 Tacos Gavilan locations open at <strong>11:00 AM</strong> today and close at regular hours.";
        } else {
            messageHtml = isEs
                ? '<strong>Horario Festivo:</strong> Las 15 sucursales de Tacos Gavilan abren hoy a las <strong>11:00 AM</strong> y cierran en su horario regular de viernes.'
                : '<strong>Holiday Hours:</strong> All 15 Tacos Gavilan locations open at <strong>11:00 AM</strong> today and close at regular Friday hours.';
        }

        return {
            dateStr: la.dateStr,
            rule,
            badge,
            tone,
            messageHtml,
            ariaLabel: isEs ? 'Aviso de horario festivo de Tacos Gavilan' : 'Tacos Gavilan holiday hours notice',
            dismissLabel: isEs ? 'Cerrar aviso de horario festivo' : 'Dismiss holiday hours notice'
        };
    };

    const tgGetStoreHolidayInfo = (slug, lang, nowDate = new Date()) => {
        if (!slug || !Object.prototype.hasOwnProperty.call(TG_STORE_WEEKLY_HOURS, slug)) return null;
        const la = tgGetLAParts(nowDate);
        const rule = tgGetOfficialHolidayRule(la.dateStr);
        if (!rule) return null;

        const sched = TG_STORE_WEEKLY_HOURS[slug];
        const isEs = lang === 'es';
        const prevEff = tgResolveEffectiveWindow(sched[(la.dayIdx + 6) % 7], tgShiftDateUTC(la.dateStr, -1));
        const todayEff = tgResolveEffectiveWindow(sched[la.dayIdx], la.dateStr);
        const nextEff = tgResolveEffectiveWindow(sched[(la.dayIdx + 1) % 7], tgShiftDateUTC(la.dateStr, 1));
        const hasDriveThru = Boolean(TG_DRIVE_THRU_SLUGS[slug]);

        const dayLabel = (isEs ? 'Hoy · ' : 'Today · ') + (isEs ? rule.shortEs : rule.shortEn);
        const timeRange = todayEff.isClosedAllDay
            ? (isEs ? 'Cerrado todo el día' : 'Closed All Day')
            : (tgFormatHour12(todayEff.openHour) + ' – ' + tgFormatHour12(todayEff.closeHour));
        const subNote = (todayEff.isEarlyClose && hasDriveThru)
            ? (isEs ? 'Comedor y Drive-Thru' : 'Dining & Drive-Thru')
            : '';

        let isOpen = false;
        let statusLabel = '';
        if (!prevEff.isClosedAllDay && prevEff.closeHour > 24 && la.nowMins < (prevEff.closeHour - 24) * 60) {
            isOpen = true;
            const c = tgFormatHour12(prevEff.closeHour);
            statusLabel = isEs ? ('Abierto hasta ' + c) : ('Open until ' + c);
        } else if (todayEff.isClosedAllDay) {
            isOpen = false;
            statusLabel = isEs ? 'Cerrado hoy' : 'Closed today';
        } else if (la.nowMins >= todayEff.openHour * 60 && la.nowMins < todayEff.closeHour * 60) {
            isOpen = true;
            const c = tgFormatHour12(todayEff.closeHour);
            statusLabel = todayEff.isEarlyClose
                ? (isEs ? ('Abierto · Cierra ' + c) : ('Open · Closes ' + c))
                : (isEs ? ('Abierto hasta ' + c) : ('Open until ' + c));
        } else if (la.nowMins < todayEff.openHour * 60) {
            isOpen = false;
            const o = tgFormatHour12(todayEff.openHour);
            statusLabel = isEs ? ('Abre hoy ' + o) : ('Opens today ' + o);
        } else if (nextEff.isClosedAllDay) {
            isOpen = false;
            const nh = isEs ? nextEff.rule.shortEs : nextEff.rule.shortEn;
            statusLabel = isEs ? ('Cerrado · Mañana cerrado (' + nh + ')') : ('Closed · Closed tomorrow (' + nh + ')');
        } else {
            isOpen = false;
            const no = tgFormatHour12(nextEff.openHour);
            statusLabel = isEs ? ('Cerrado · Abre mañana ' + no) : ('Closed · Opens tomorrow ' + no);
        }

        return {
            slug,
            dateStr: la.dateStr,
            rule,
            dayLabel,
            timeRange,
            subNote,
            isOpen,
            isClosedAllDay: todayEff.isClosedAllDay,
            statusLabel
        };
    };

    const tgEnsureHolidayStyles = () => {
        if (document.getElementById('tg-holiday-notice-styles')) return;
        const styleEl = document.createElement('style');
        styleEl.id = 'tg-holiday-notice-styles';
        styleEl.textContent = `
            .tg-holiday-banner {
                position: relative;
                z-index: 950;
                width: 100%;
                margin-top: var(--header-height, 142px);
                background: linear-gradient(90deg, #1d100c 0%, #151210 50%, #1d100c 100%);
                border-top: 1px solid rgba(255, 199, 44, 0.25);
                border-bottom: 2px solid #FFC72C;
                color: #ffffff;
                box-shadow: 0 8px 28px rgba(0, 0, 0, 0.48);
            }
            .tg-holiday-banner-inner {
                max-width: 1240px;
                margin: 0 auto;
                padding: 0.78rem 2.9rem 0.78rem 1.25rem;
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 0.75rem;
                flex-wrap: wrap;
                text-align: center;
                position: relative;
            }
            .tg-holiday-banner-badge {
                display: inline-flex;
                align-items: center;
                gap: 0.4rem;
                padding: 0.24rem 0.68rem;
                border-radius: 999px;
                font-size: 0.72rem;
                font-weight: 800;
                letter-spacing: 0.08em;
                text-transform: uppercase;
                background: #DA291C;
                color: #ffffff;
                white-space: nowrap;
                flex-shrink: 0;
            }
            .tg-holiday-banner--gold .tg-holiday-banner-badge {
                background: #FFC72C;
                color: #14110e;
            }
            .tg-holiday-banner-text {
                margin: 0;
                font-size: 0.92rem;
                line-height: 1.45;
                color: rgba(255, 255, 255, 0.95);
                font-weight: 500;
            }
            .tg-holiday-banner-text strong {
                color: #FFC72C;
                font-weight: 800;
            }
            .tg-holiday-banner-close {
                position: absolute;
                right: 0.75rem;
                top: 50%;
                transform: translateY(-50%);
                width: 32px;
                height: 32px;
                border-radius: 50%;
                border: 1px solid rgba(255, 255, 255, 0.22);
                background: rgba(255, 255, 255, 0.06);
                color: #ffffff;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                transition: background 0.2s, border-color 0.2s, color 0.2s;
            }
            .tg-holiday-banner-close:hover,
            .tg-holiday-banner-close:focus-visible {
                background: #DA291C;
                border-color: #DA291C;
                color: #ffffff;
                outline: 2px solid #FFC72C;
                outline-offset: 2px;
            }
            html.tg-holiday-banner-active .hero {
                margin-top: 0 !important;
            }
            html.tg-holiday-banner-active .page-content-wrapper,
            html.tg-holiday-banner-active .legal-page-wrapper,
            html.tg-holiday-banner-active .error-page-wrapper {
                padding-top: 2rem !important;
            }
            html.tg-holiday-banner-active .location-page-hero {
                padding-top: 2.75rem !important;
            }
            @media (max-width: 768px) {
                .tg-holiday-banner {
                    margin-top: calc(var(--header-height, 108px) + var(--sat, 0px));
                }
                .tg-holiday-banner-inner {
                    padding: 0.7rem 2.6rem 0.7rem 0.95rem;
                    justify-content: flex-start;
                    text-align: left;
                    gap: 0.45rem;
                }
                .tg-holiday-banner-text {
                    font-size: 0.84rem;
                }
                .tg-holiday-banner-close {
                    top: 0.65rem;
                    right: 0.55rem;
                    transform: none;
                }
            }
            .tg-holiday-schedule-row {
                display: flex;
                justify-content: space-between;
                align-items: flex-start;
                gap: 0.75rem;
                padding: 0.55rem 0.7rem;
                margin-bottom: 0.45rem;
                border-radius: 9px;
                background: rgba(255, 199, 44, 0.12);
                border: 1px solid rgba(255, 199, 44, 0.48);
            }
            .tg-holiday-schedule-row.is-closed-day {
                background: rgba(218, 41, 28, 0.16);
                border-color: rgba(218, 41, 28, 0.55);
            }
            .tg-holiday-row-left {
                display: flex;
                flex-direction: column;
                gap: 0.25rem;
                min-width: 0;
            }
            .tg-holiday-row-day {
                font-size: 0.84rem;
                font-weight: 800;
                color: #FFC72C;
                line-height: 1.25;
            }
            .tg-holiday-schedule-row.is-closed-day .tg-holiday-row-day {
                color: #ff9c94;
            }
            .tg-holiday-row-right {
                display: flex;
                flex-direction: column;
                align-items: flex-end;
                gap: 0.15rem;
                flex-shrink: 0;
            }
            .tg-holiday-row-time {
                font-size: 0.88rem;
                font-weight: 800;
                color: #ffffff;
                font-variant-numeric: tabular-nums;
                white-space: nowrap;
            }
            .tg-holiday-row-sub {
                font-size: 0.7rem;
                font-weight: 600;
                color: rgba(255, 255, 255, 0.78);
                white-space: nowrap;
            }
            .tg-holiday-status-pill {
                display: inline-flex;
                align-items: center;
                gap: 0.35rem;
                width: fit-content;
                font-size: 0.72rem;
                font-weight: 700;
                padding: 0.16rem 0.52rem;
                border-radius: 999px;
                line-height: 1.25;
            }
            .tg-holiday-status-pill.is-open {
                background: rgba(34, 197, 94, 0.18);
                border: 1px solid rgba(74, 222, 128, 0.45);
                color: #86efac;
            }
            .tg-holiday-status-pill.is-closed {
                background: rgba(218, 41, 28, 0.24);
                border: 1px solid rgba(248, 113, 113, 0.48);
                color: #fecaca;
            }
            .tg-holiday-status-dot {
                width: 6px;
                height: 6px;
                border-radius: 50%;
                background: currentColor;
                flex-shrink: 0;
            }
            .tg-home-holiday-pill {
                display: inline-flex;
                align-items: center;
                gap: 0.4rem;
                margin: 0.45rem auto 0.25rem;
                padding: 0.28rem 0.65rem;
                border-radius: 999px;
                font-size: 0.76rem;
                font-weight: 700;
                line-height: 1.3;
                background: rgba(255, 199, 44, 0.12);
                border: 1px solid rgba(255, 199, 44, 0.42);
                color: #FFC72C;
                max-width: 100%;
                flex-wrap: wrap;
                justify-content: center;
            }
            .tg-home-holiday-pill.is-closed {
                background: rgba(218, 41, 28, 0.2);
                border-color: rgba(248, 113, 113, 0.48);
                color: #fecaca;
            }
            .tg-home-holiday-pill .tg-holiday-status-dot {
                background: #4ade80;
            }
            .tg-home-holiday-pill.is-closed .tg-holiday-status-dot {
                background: #f87171;
            }
            .map-popup-hour-line.is-holiday {
                background: rgba(255, 199, 44, 0.14);
                border: 1px solid rgba(255, 199, 44, 0.42);
                border-radius: 6px;
                padding: 0.25rem 0.45rem;
                margin-bottom: 0.3rem;
            }
            .map-popup-hour-line.is-holiday .map-popup-hour-day,
            .map-popup-hour-line.is-holiday .map-popup-hour-time {
                color: #FFC72C;
                font-weight: 800;
            }
        `;
        document.head.appendChild(styleEl);
    };

    const tgRenderHolidayScheduleRowHtml = (info) => {
        if (!info) return '';
        return `
            <div class="tg-holiday-schedule-row${info.isClosedAllDay ? ' is-closed-day' : ''}" data-tg-holiday-injected="1">
                <div class="tg-holiday-row-left">
                    <span class="tg-holiday-row-day">${info.dayLabel}</span>
                    <span class="tg-holiday-status-pill ${info.isOpen ? 'is-open' : 'is-closed'}">
                        <span class="tg-holiday-status-dot" aria-hidden="true"></span>
                        <span>${info.statusLabel}</span>
                    </span>
                </div>
                <div class="tg-holiday-row-right">
                    <span class="tg-holiday-row-time">${info.timeRange}</span>
                    ${info.subNote ? `<span class="tg-holiday-row-sub">${info.subNote}</span>` : ''}
                </div>
            </div>
        `;
    };

    const tgSyncHolidayNoticeUI = (nowDate = new Date()) => {
        const lang = currentLang === 'es' ? 'es' : 'en';
        const bannerData = tgBuildHolidayBannerPayload(lang, nowDate);

        if (!bannerData) {
            const existingBanner = document.getElementById('tg-holiday-banner');
            if (existingBanner) existingBanner.remove();
            document.documentElement.classList.remove('tg-holiday-banner-active');
            document.querySelectorAll('[data-tg-holiday-injected="1"]').forEach(el => el.remove());
            return null;
        }

        tgEnsureHolidayStyles();

        // 1. Top Bilingual Holiday Banner (unless user dismissed for today's date in this session)
        let dismissed = false;
        try {
            dismissed = sessionStorage.getItem('tg_holiday_banner_dismissed_' + bannerData.dateStr) === '1';
        } catch (e) {}

        let bannerEl = document.getElementById('tg-holiday-banner');
        if (dismissed) {
            if (bannerEl) bannerEl.remove();
            document.documentElement.classList.remove('tg-holiday-banner-active');
        } else {
            if (!bannerEl) {
                bannerEl = document.createElement('div');
                bannerEl.id = 'tg-holiday-banner';
                const headerEl = document.getElementById('header') || document.querySelector('header.header');
                if (headerEl && headerEl.parentNode) {
                    headerEl.insertAdjacentElement('afterend', bannerEl);
                } else {
                    document.body.prepend(bannerEl);
                }
            }
            bannerEl.className = 'tg-holiday-banner tg-holiday-banner--' + bannerData.tone;
            bannerEl.setAttribute('role', 'region');
            bannerEl.setAttribute('aria-label', bannerData.ariaLabel);
            bannerEl.innerHTML = `
                <div class="tg-holiday-banner-inner">
                    <span class="tg-holiday-banner-badge">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                        <span>${bannerData.badge}</span>
                    </span>
                    <p class="tg-holiday-banner-text">${bannerData.messageHtml}</p>
                    <button type="button" class="tg-holiday-banner-close" id="tg-holiday-banner-close" aria-label="${bannerData.dismissLabel}">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                </div>
            `;
            document.documentElement.classList.add('tg-holiday-banner-active');

            const closeBtn = document.getElementById('tg-holiday-banner-close');
            if (closeBtn) {
                closeBtn.addEventListener('click', () => {
                    try {
                        sessionStorage.setItem('tg_holiday_banner_dismissed_' + bannerData.dateStr, '1');
                    } catch (e) {}
                    bannerEl.remove();
                    document.documentElement.classList.remove('tg-holiday-banner-active');
                });
            }
        }

        // 2. Per-Store Holiday Hours Row on /locations/ directory cards (.store-card[data-store])
        document.querySelectorAll('.store-card[data-store]').forEach((card) => {
            const slug = card.getAttribute('data-store');
            const rowsWrap = card.querySelector('.schedule-rows');
            if (!slug || !rowsWrap) return;
            rowsWrap.querySelectorAll('[data-tg-holiday-injected="1"]').forEach(el => el.remove());
            const info = tgGetStoreHolidayInfo(slug, lang, nowDate);
            if (info) {
                rowsWrap.insertAdjacentHTML('afterbegin', tgRenderHolidayScheduleRowHtml(info));
            }
        });

        // 3. Individual Store Landing Page (/locations/<slug>/index.html)
        const detailsCardEl = document.querySelector('.location-details-card');
        if (detailsCardEl) {
            const pathMatch = window.location.pathname.match(/\/locations\/([a-z0-9-]+)\/?/i);
            const pageSlug = pathMatch ? pathMatch[1].toLowerCase() : null;
            const rowsWrap = detailsCardEl.querySelector('.schedule-rows');
            if (pageSlug && rowsWrap) {
                rowsWrap.querySelectorAll('[data-tg-holiday-injected="1"]').forEach(el => el.remove());
                const info = tgGetStoreHolidayInfo(pageSlug, lang, nowDate);
                if (info) {
                    rowsWrap.insertAdjacentHTML('afterbegin', tgRenderHolidayScheduleRowHtml(info));
                }
            }
        }

        return bannerData;
    };

    window.__tgHolidayEngine = {
        getOfficialHolidayRule: tgGetOfficialHolidayRule,
        buildBannerPayload: tgBuildHolidayBannerPayload,
        getStoreHolidayInfo: tgGetStoreHolidayInfo,
        renderScheduleRowHtml: tgRenderHolidayScheduleRowHtml,
        syncUI: tgSyncHolidayNoticeUI,
        schedules: TG_STORE_WEEKLY_HOURS,
        driveThruSlugs: TG_DRIVE_THRU_SLUGS
    };

    tgSyncHolidayNoticeUI();
    setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            tgSyncHolidayNoticeUI();
        }
    }, 60000);

});


