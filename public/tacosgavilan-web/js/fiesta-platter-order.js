/**
 * @module TacosGavilan/FiestaPlatterOrder
 * @description Selector de sucursal accesible y bilingüe (EN/ES) para redirigir los pedidos de
 * Fiesta Platter desde tacosgavilan.com directamente a Toast Online Ordering (`order.toasttab.com`)
 * exactamente en la sección Fiesta Platters (`#menuGroup-825ea368-39dc-4679-b3d8-dcaa52c6b540`)
 * o en el paquete específico (`15-20`, `20-25`, `25-30`, `30-40 People`), evitando el menú completo
 * y manteniendo los pedidos regulares intactos en `order.online`.
 *
 * @businessRules
 * - Marca oficial estricta: Tacos Gavilan (precios en USD).
 * - Sucursales de Los Ángeles (#5, #6, #7) siempre nombradas con ciudad + entrecalles oficiales:
 *   `Los Angeles (Vernon & Broadway)`, `Los Angeles (Central & Washington)`, `Los Angeles (Slauson & Broadway)`
 *   (y sus equivalentes en español con `Los Ángeles (... y ...)`).
 * - Los 15 restaurantes comparten exactamente el mismo `menuGroup` GUID y los 4 GUIDs de paquetes
 *   Fiesta Platter verificados contra la API oficial de Toast Menus.
 * - La opción opcional "Near Me / Cerca de Mí" calcula distancias Haversine únicamente en memoria
 *   local del navegador sin transmitir ni guardar coordenadas GPS en servidores.
 *
 * @dataFlow
 * - Botones `[data-fiesta-order]` en `/fiesta-platter/index.html` -> abre modal accesible `#fiesta-store-modal`
 *   -> actualiza enlaces reales `<a href="https://order.toasttab.com/online/<slug>...">` de las 15 tiendas
 *   -> guarda última tienda elegida en `localStorage` (`tg_fiesta_last_store`).
 *
 * @notes
 * - 2026-12-04: Creado para migrar exclusivamente los pedidos de Fiesta Platter a Toast Online
 *   (`$5.99` delivery tarifa plana <= 6 mi / `$7.74` > 6 mi + Toast Rewards) con enlaces directos exactos.
 * - 2026-12-04 (v2): Guarda clave de estado de geolocalización (`nearMeState`) en memoria local para
 *   re-traducir `#fiesta-near-me-status` y el `aria-label` de la lista en vivo al alternar EN ↔ ES sin
 *   volver a invocar `navigator.geolocation`.
 */

(function () {
    'use strict';

    var FIESTA_GROUP_HASH = '#menuGroup-825ea368-39dc-4679-b3d8-dcaa52c6b540';

    var FIESTA_PACKAGES = {
        menu: {
            suffix: FIESTA_GROUP_HASH,
            labelEn: 'Fiesta Platters Menu',
            labelEs: 'Menú de Fiesta Platters',
            price: ''
        },
        '15-20': {
            suffix: '/item-15-20-people_d9f81551-b3a5-48df-b4ee-3aa9e670bf0e',
            labelEn: 'Fiesta Platter · 15–20 People',
            labelEs: 'Fiesta Platter · 15 a 20 Personas',
            price: '$201.99'
        },
        '20-25': {
            suffix: '/item-20-25-people_ae79ea50-d835-44b3-92a2-4e746e03fb10',
            labelEn: 'Fiesta Platter · 20–25 People',
            labelEs: 'Fiesta Platter · 20 a 25 Personas',
            price: '$245.79'
        },
        '25-30': {
            suffix: '/item-25-30-people_e99e2f29-75d6-46e8-99e0-1cf072b636e5',
            labelEn: 'Fiesta Platter · 25–30 People',
            labelEs: 'Fiesta Platter · 25 a 30 Personas',
            price: '$301.69'
        },
        '30-40': {
            suffix: '/item-30-40-people_81e1e9f7-de80-4f50-80ef-5e3d76541ef0',
            labelEn: 'Fiesta Platter · 30–40 People',
            labelEs: 'Fiesta Platter · 30 a 40 Personas',
            price: '$373.89'
        }
    };

    var FIESTA_STORES = [
        {
            slug: 'azusa',
            nameEn: 'Azusa',
            nameEs: 'Azusa',
            crossEn: 'Azusa & Arrow',
            crossEs: 'Azusa y Arrow',
            address: '887 S. Azusa Ave, Azusa, CA 91702',
            phone: '(626) 969-1011',
            lat: 34.107074,
            lng: -117.908194,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-azusa-887-s-azusa'
        },
        {
            slug: 'bell',
            nameEn: 'Bell',
            nameEs: 'Bell',
            crossEn: 'Florence & Atlantic',
            crossEs: 'Florence y Atlantic',
            address: '4406 E Florence Ave, Bell, CA 90201',
            phone: '(323) 771-1722',
            lat: 33.970395,
            lng: -118.188871,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-bell-4406-e-florence-ave'
        },
        {
            slug: 'downey',
            nameEn: 'Downey',
            nameEs: 'Downey',
            crossEn: 'Florence & Paramount',
            crossEs: 'Florence y Paramount',
            address: '7947 E. Florence Ave, Downey, CA 90240',
            phone: '(562) 927-7486',
            lat: 33.953703,
            lng: -118.130299,
            toastOnlineUrl: 'https://order.toasttab.com/online/tegdowney'
        },
        {
            slug: 'hollywood',
            nameEn: 'Hollywood',
            nameEs: 'Hollywood',
            crossEn: 'Sunset & La Brea',
            crossEs: 'Sunset y La Brea',
            address: '7070 Sunset Blvd, Los Angeles, CA 90028',
            phone: '(323) 963-7993',
            lat: 34.097757,
            lng: -118.34389,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-hollywood-7070-sunset-blvd'
        },
        {
            slug: 'huntington-park',
            nameEn: 'Huntington Park',
            nameEs: 'Huntington Park',
            crossEn: 'Florence & Santa Fe',
            crossEs: 'Florence y Santa Fe',
            address: '2425 E. Florence Ave, Huntington Park, CA 90255',
            phone: '(323) 581-7309',
            lat: 33.975055,
            lng: -118.229235,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-huntington-park-2425-e-florence'
        },
        {
            slug: 'la-puente',
            nameEn: 'La Puente',
            nameEs: 'La Puente',
            crossEn: '605 FWY & Valley',
            crossEs: '605 Freeway y Valley',
            address: '13009 Valley Blvd, La Puente, CA 91746',
            phone: '(626) 336-3000',
            lat: 34.053251,
            lng: -118.001777,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-la-puente-13009-valley-blvd'
        },
        {
            slug: 'la-central',
            nameEn: 'Los Angeles (Central & Washington)',
            nameEs: 'Los Ángeles (Central y Washington)',
            crossEn: 'Drive-Thru · Central & Washington',
            crossEs: 'Drive-Thru · Central y Washington',
            address: '1900 S. Central Ave, Los Angeles, CA 90011',
            phone: '(213) 742-6677',
            lat: 34.023884,
            lng: -118.250561,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-la-central-1900-s-central-ave'
        },
        {
            slug: 'slauson',
            nameEn: 'Los Angeles (Slauson & Broadway)',
            nameEs: 'Los Ángeles (Slauson y Broadway)',
            crossEn: 'Slauson & Broadway',
            crossEs: 'Slauson y Broadway',
            address: '5833 S. Broadway, Los Angeles, CA 90003',
            phone: '(323) 615-0084',
            lat: 33.98894,
            lng: -118.278609,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-slauson-5833-s-broadway'
        },
        {
            slug: 'la-broadway',
            nameEn: 'Los Angeles (Vernon & Broadway)',
            nameEs: 'Los Ángeles (Vernon y Broadway)',
            crossEn: 'Vernon & Broadway',
            crossEs: 'Vernon y Broadway',
            address: '4380 S. Broadway, Los Angeles, CA 90037',
            phone: '(323) 233-2302',
            lat: 34.004005,
            lng: -118.278106,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-la-broadway-4380-s-broadway-ave'
        },
        {
            slug: 'lynwood',
            nameEn: 'Lynwood',
            nameEs: 'Lynwood',
            crossEn: 'Imperial & Long Beach',
            crossEs: 'Imperial y Long Beach',
            address: '3220 E. Imperial Hwy, Lynwood, CA 90262',
            phone: '(424) 785-5535',
            lat: 33.930001,
            lng: -118.21232,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-lynwood-3220-e-imperial-hwy'
        },
        {
            slug: 'norwalk',
            nameEn: 'Norwalk',
            nameEs: 'Norwalk',
            crossEn: 'Rosecrans & Studebaker',
            crossEs: 'Rosecrans y Studebaker',
            address: '10968 Rosecrans Ave, Norwalk, CA 90650',
            phone: '(562) 651-0045',
            lat: 33.90181,
            lng: -118.100403,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-norwalk-10968-rosecrans-ave'
        },
        {
            slug: 'rialto',
            nameEn: 'Rialto',
            nameEs: 'Rialto',
            crossEn: 'Baseline & Riverside',
            crossEs: 'Baseline y Riverside',
            address: '115 E. Baseline Rd, Rialto, CA 92376',
            phone: '(909) 562-0430',
            lat: 34.1211,
            lng: -117.370048,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-rialto-115-e-baseline-road'
        },
        {
            slug: 'santa-ana',
            nameEn: 'Santa Ana',
            nameEs: 'Santa Ana',
            crossEn: '17th & Grand',
            crossEs: '17th y Grand',
            address: '1258 E. 17th St, Santa Ana, CA 92701',
            phone: '(714) 480-0713',
            lat: 33.759621,
            lng: -117.852252,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-santa-ana-1258-e-17th-st'
        },
        {
            slug: 'south-gate',
            nameEn: 'South Gate',
            nameEs: 'South Gate',
            crossEn: 'Firestone & Garfield',
            crossEs: 'Firestone y Garfield',
            address: '5800 Firestone Blvd, South Gate, CA 90280',
            phone: '(562) 806-1200',
            lat: 33.948795,
            lng: -118.164767,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-south-gate-5800-firestone-blvd'
        },
        {
            slug: 'west-covina',
            nameEn: 'West Covina',
            nameEs: 'West Covina',
            crossEn: '10 FWY & Azusa',
            crossEs: '10 Freeway y Azusa',
            address: '101 S. Azusa Ave, West Covina, CA 91791',
            phone: '(626) 917-2662',
            lat: 34.070966,
            lng: -117.90815,
            toastOnlineUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-west-covina'
        }
    ];

    var STORAGE_KEY = 'tg_fiesta_last_store';
    var NEAR_ME_MESSAGES = {
        unsupported: {
            en: 'Geolocation is not supported by your browser.',
            es: 'Tu navegador no soporta ubicación.'
        },
        loading: {
            en: 'Finding your nearest location...',
            es: 'Buscando tu sucursal más cercana...'
        },
        success: {
            en: 'Locations sorted by distance (calculated locally).',
            es: 'Sucursales ordenadas por cercanía (calculado localmente).'
        },
        error: {
            en: 'Could not access location. Please choose your location from the list.',
            es: 'No pudimos leer tu ubicación. Selecciona tu sucursal de la lista.'
        }
    };
    var activePackageKey = 'menu';
    var userCoords = null;
    var nearMeState = '';
    var lastFocusedElement = null;

    function getLang() {
        var htmlLang = (document.documentElement.lang || '').toLowerCase();
        if (htmlLang.indexOf('es') === 0) return 'es';
        try {
            var stored = localStorage.getItem('tacosgavilan_lang');
            if (stored === 'es') return 'es';
        } catch (e) {}
        return 'en';
    }

    function getLastStoreSlug() {
        try {
            return localStorage.getItem(STORAGE_KEY) || '';
        } catch (e) {
            return '';
        }
    }

    function setLastStoreSlug(slug) {
        try {
            localStorage.setItem(STORAGE_KEY, slug);
        } catch (e) {}
    }

    function haversineMiles(lat1, lon1, lat2, lon2) {
        var R = 3958.8;
        var toRad = function (deg) { return (deg * Math.PI) / 180; };
        var dLat = toRad(lat2 - lat1);
        var dLon = toRad(lon2 - lon1);
        var a =
            Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function buildFiestaUrl(store, pkgKey) {
        var pkg = FIESTA_PACKAGES[pkgKey] || FIESTA_PACKAGES.menu;
        return store.toastOnlineUrl.replace(/\/+$/, '') + pkg.suffix;
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function initFiestaStorePicker() {
        var modal = document.getElementById('fiesta-store-modal');
        if (!modal) return;

        var dialog = modal.querySelector('.fiesta-modal-dialog');
        var listEl = document.getElementById('fiesta-store-list');
        var searchInput = document.getElementById('fiesta-store-search');
        var nearMeBtn = document.getElementById('fiesta-near-me-btn');
        var nearMeStatus = document.getElementById('fiesta-near-me-status');
        var pkgBadgeEl = document.getElementById('fiesta-modal-pkg-badge');
        var titleEl = document.getElementById('fiesta-modal-title');
        var subtitleEl = document.getElementById('fiesta-modal-subtitle');
        var closeBtn = document.getElementById('fiesta-modal-close');

        function renderNearMeStatus() {
            if (!nearMeStatus) return;
            var msg = nearMeState && NEAR_ME_MESSAGES[nearMeState];
            if (!msg) {
                nearMeStatus.textContent = '';
                return;
            }
            nearMeStatus.textContent = getLang() === 'es' ? msg.es : msg.en;
        }

        function renderModalCopy() {
            var isEs = getLang() === 'es';
            var pkg = FIESTA_PACKAGES[activePackageKey] || FIESTA_PACKAGES.menu;
            if (titleEl) {
                titleEl.textContent = isEs
                    ? 'Elige Tu Sucursal Tacos Gavilan'
                    : 'Choose Your Tacos Gavilan Location';
            }
            if (subtitleEl) {
                subtitleEl.textContent = isEs
                    ? 'Te llevaremos directamente al menú de Fiesta Platters en Toast Online (para recoger o envío a domicilio).'
                    : 'We will take you straight to the Fiesta Platters menu on Toast Online (for pickup or delivery).';
            }
            if (pkgBadgeEl) {
                var pkgText = isEs ? pkg.labelEs : pkg.labelEn;
                pkgBadgeEl.textContent = pkg.price ? (pkgText + ' · ' + pkg.price) : pkgText;
            }
            if (searchInput) {
                searchInput.placeholder = isEs
                    ? 'Buscar ciudad, calle o código postal...'
                    : 'Search city, street, or ZIP...';
                searchInput.setAttribute('aria-label', isEs ? 'Buscar sucursal' : 'Search location');
            }
            if (nearMeBtn && !nearMeBtn.disabled) {
                nearMeBtn.innerHTML =
                    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg> ' +
                    (isEs ? 'Cerca de Mí' : 'Near Me');
            }
            if (closeBtn) {
                closeBtn.setAttribute('aria-label', isEs ? 'Cerrar selector de sucursal' : 'Close location selector');
            }
            if (listEl) {
                listEl.setAttribute('aria-label', isEs ? 'Sucursales de Tacos Gavilan' : 'Tacos Gavilan Locations');
            }
            renderNearMeStatus();
        }

        function renderStoreList() {
            if (!listEl) return;
            var isEs = getLang() === 'es';
            var query = (searchInput && searchInput.value ? searchInput.value : '').trim().toLowerCase();
            var lastSlug = getLastStoreSlug();

            var items = FIESTA_STORES.map(function (st) {
                var dist = userCoords
                    ? haversineMiles(userCoords.lat, userCoords.lng, st.lat, st.lng)
                    : null;
                return {
                    store: st,
                    distance: dist,
                    isLast: st.slug === lastSlug
                };
            });

            if (query) {
                items = items.filter(function (entry) {
                    var st = entry.store;
                    var haystack = (
                        st.nameEn + ' ' + st.nameEs + ' ' +
                        st.crossEn + ' ' + st.crossEs + ' ' +
                        st.address
                    ).toLowerCase();
                    return haystack.indexOf(query) !== -1;
                });
            }

            if (userCoords) {
                items.sort(function (a, b) {
                    return (a.distance === null ? 9999 : a.distance) - (b.distance === null ? 9999 : b.distance);
                });
            } else {
                items.sort(function (a, b) {
                    if (a.isLast && !b.isLast) return -1;
                    if (!a.isLast && b.isLast) return 1;
                    var nameA = isEs ? a.store.nameEs : a.store.nameEn;
                    var nameB = isEs ? b.store.nameEs : b.store.nameEn;
                    return nameA.localeCompare(nameB);
                });
            }

            if (items.length === 0) {
                listEl.innerHTML =
                    '<p class="fiesta-store-empty">' +
                    (isEs
                        ? 'No encontramos sucursales con esa búsqueda.'
                        : 'No locations matched your search.') +
                    '</p>';
                return;
            }

            var html = items.map(function (entry, idx) {
                var st = entry.store;
                var href = buildFiestaUrl(st, activePackageKey);
                var displayName = isEs ? st.nameEs : st.nameEn;
                var crossLabel = isEs ? st.crossEs : st.crossEn;
                var pills = '';

                if (userCoords && idx === 0 && entry.distance !== null) {
                    pills +=
                        '<span class="fiesta-store-pill fiesta-store-pill--nearest">' +
                        (isEs ? 'MÁS CERCANA · ' : 'NEAREST · ') +
                        entry.distance.toFixed(1) + ' mi</span>';
                } else if (entry.distance !== null) {
                    pills +=
                        '<span class="fiesta-store-pill">' +
                        entry.distance.toFixed(1) + ' mi</span>';
                }

                if (entry.isLast) {
                    pills +=
                        '<span class="fiesta-store-pill fiesta-store-pill--recent">' +
                        (isEs ? 'Última Selección' : 'Last Selected') +
                        '</span>';
                }

                var actionLabel = isEs ? 'Ordenar' : 'Order';

                return (
                    '<a class="fiesta-store-option" href="' + escapeHtml(href) + '" ' +
                    'target="_blank" rel="noopener noreferrer" data-store-slug="' + escapeHtml(st.slug) + '">' +
                        '<div class="fiesta-store-option-main">' +
                            '<div class="fiesta-store-option-top">' +
                                '<span class="fiesta-store-option-name">' + escapeHtml(displayName) + '</span>' +
                                pills +
                            '</div>' +
                            '<div class="fiesta-store-option-meta">' +
                                '<span>' + escapeHtml(crossLabel) + '</span>' +
                                '<span aria-hidden="true"> · </span>' +
                                '<span>' + escapeHtml(st.address) + '</span>' +
                            '</div>' +
                        '</div>' +
                        '<span class="fiesta-store-option-cta">' +
                            escapeHtml(actionLabel) +
                            ' <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>' +
                        '</span>' +
                    '</a>'
                );
            }).join('');

            listEl.innerHTML = html;
        }

        function openModal(pkgKey) {
            activePackageKey = FIESTA_PACKAGES[pkgKey] ? pkgKey : 'menu';
            lastFocusedElement = document.activeElement;
            renderModalCopy();
            renderStoreList();
            modal.classList.add('is-open');
            modal.setAttribute('aria-hidden', 'false');
            document.body.style.overflow = 'hidden';
            setTimeout(function () {
                if (searchInput) {
                    searchInput.focus();
                } else if (closeBtn) {
                    closeBtn.focus();
                }
            }, 40);
        }

        function closeModal() {
            modal.classList.remove('is-open');
            modal.setAttribute('aria-hidden', 'true');
            document.body.style.overflow = '';
            if (lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
                lastFocusedElement.focus();
            }
        }

        // Bind all Fiesta Platter ordering CTAs
        document.querySelectorAll('[data-fiesta-order]').forEach(function (trigger) {
            trigger.addEventListener('click', function (e) {
                e.preventDefault();
                var pkgKey = trigger.getAttribute('data-fiesta-order') || 'menu';
                openModal(pkgKey);
            });
        });

        // Save selected store when clicking any store link
        if (listEl) {
            listEl.addEventListener('click', function (e) {
                var link = e.target && e.target.closest ? e.target.closest('a[data-store-slug]') : null;
                if (!link) return;
                var slug = link.getAttribute('data-store-slug');
                if (slug) {
                    setLastStoreSlug(slug);
                }
                setTimeout(closeModal, 120);
            });
        }

        if (searchInput) {
            searchInput.addEventListener('input', renderStoreList);
        }

        if (nearMeBtn) {
            nearMeBtn.addEventListener('click', function () {
                if (!navigator.geolocation) {
                    nearMeState = 'unsupported';
                    renderNearMeStatus();
                    return;
                }
                nearMeBtn.disabled = true;
                nearMeState = 'loading';
                renderNearMeStatus();
                navigator.geolocation.getCurrentPosition(
                    function (pos) {
                        userCoords = {
                            lat: pos.coords.latitude,
                            lng: pos.coords.longitude
                        };
                        nearMeBtn.disabled = false;
                        nearMeState = 'success';
                        renderModalCopy();
                        renderStoreList();
                    },
                    function () {
                        nearMeBtn.disabled = false;
                        nearMeState = 'error';
                        renderModalCopy();
                    },
                    { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
                );
            });
        }

        if (closeBtn) {
            closeBtn.addEventListener('click', closeModal);
        }

        modal.addEventListener('click', function (e) {
            if (e.target === modal) {
                closeModal();
            }
        });

        // Keyboard Escape & focus trap
        document.addEventListener('keydown', function (e) {
            if (!modal.classList.contains('is-open')) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                closeModal();
                return;
            }
            if (e.key === 'Tab' && dialog) {
                var focusables = Array.prototype.slice.call(
                    dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')
                );
                if (focusables.length === 0) return;
                var first = focusables[0];
                var last = focusables[focusables.length - 1];
                if (e.shiftKey && document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
        });

        // Sync copy when language toggle is clicked
        var langToggle = document.getElementById('lang-toggle');
        if (langToggle) {
            langToggle.addEventListener('click', function () {
                setTimeout(function () {
                    renderModalCopy();
                    if (modal.classList.contains('is-open')) {
                        renderStoreList();
                    }
                }, 40);
            });
        }

        // Expose canonical helper for automated verification & diagnostics
        window.__tgFiestaOrder = {
            groupHash: FIESTA_GROUP_HASH,
            packages: FIESTA_PACKAGES,
            stores: FIESTA_STORES,
            buildFiestaUrl: buildFiestaUrl,
            openModal: openModal,
            getNearMeState: function () { return nearMeState; }
        };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initFiestaStorePicker);
    } else {
        initFiestaStorePicker();
    }
})();
