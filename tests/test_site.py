import re
import unittest
from base64 import b64encode
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urljoin, urlsplit
from xml.etree import ElementTree as ET

SITE = Path(__file__).resolve().parents[1] / 'docs'
ORIGIN = 'https://burningsky.org'
CANONICAL = ('/', '/skydiving/', '/fireflies/', '/camping/', '/contact/', '/rules/', '/privacy/')
LEGACY = ('/cookie-policy/', '/privacy-tools/')
SOCIAL_IMAGE = 'assets/images/burning-sky-social.jpg'
SOCIAL_SIZE = (1200, 630)
NOFOLLOW_HOSTS = {'fb.me', 'www.instagram.com', 'donate.stripe.com', 'paypal.me', 'forms.gle', 'www.twilio.com', 'www.cloudflare.com'}
LOCAL_HOSTS = {'burningsky.org', 'www.burningsky.org'}
OUTBOUND = {
    'https://fb.me/BurningSkyCamp',
    'https://www.instagram.com/burningskydivers',
    'https://donate.stripe.com/6oUaEQ7Xtf2H5lY9Wl83C01',
    'https://paypal.me/burningsky',
    'https://forms.gle/64idh4VNycFEQHLaA',
    'https://burningman.org/',
    'https://burningman.org/black-rock-city/preparation/leaving-no-trace/',
    'https://burningman.org/about-us/10-principles/',
    'https://www.uspa.org/',
    'https://www.twilio.com/en-us/legal/privacy',
    'https://www.cloudflare.com/privacypolicy/',
}
PUBLISHED_FILES = {
    '.nojekyll', '404.html', 'robots.txt', 'sitemap.xml', 'assets/site.css', 'assets/contact.js',
    'assets/favicon-32.png', 'assets/favicon-64.png', 'assets/images/burning-sky-banner.jpg',
    SOCIAL_IMAGE, 'assets/images/parachute.svg', 'assets/images/plane.svg', 'assets/images/tent.svg',
} | {route.lstrip('/') + 'index.html' for route in CANONICAL + LEGACY}


class Page(HTMLParser):
    def __init__(self, path):
        super().__init__()
        self.tags = []
        self.feed(path.read_text(encoding='utf-8'))

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


def route_file(route):
    return SITE / route.lstrip('/') / 'index.html'


class StaticSiteTests(unittest.TestCase):
    def test_external_links_isolate_tabs_and_referrers(self):
        outbound = set()
        for path in SITE.rglob('*.html'):
            tags = Page(path).tags
            if path.name == 'index.html':
                self.assertIn(('span', {'id': 'new-tab-note', 'hidden': None}), tags)
            for tag, attrs in tags:
                if tag != 'a' or 'href' not in attrs:
                    continue
                url = urlsplit(attrs['href'])
                with self.subTest(page=path.relative_to(SITE), href=attrs['href']):
                    rel = set((attrs.get('rel') or '').split())
                    self.assertNotIn('ping', attrs)
                    if url.netloc and url.hostname not in LOCAL_HOSTS:
                        outbound.add(attrs['href'])
                        self.assertEqual(url.scheme, 'https')
                        self.assertIsNone(url.username)
                        self.assertIsNone(url.password)
                        self.assertEqual(attrs.get('target'), '_blank')
                        self.assertTrue({'noopener', 'noreferrer'} <= rel)
                        self.assertEqual('nofollow' in rel, url.hostname in NOFOLLOW_HOSTS)
                        self.assertEqual(attrs.get('aria-describedby'), 'new-tab-note')
                    else:
                        self.assertIn(url.scheme, {'', 'https'})
                        self.assertNotEqual(attrs.get('target'), '_blank')
                        self.assertNotIn('nofollow', rel)
        self.assertEqual(outbound, OUTBOUND)

    def test_documents_have_a_restrictive_static_preview_policy(self):
        for path in SITE.rglob('*.html'):
            with self.subTest(page=path.relative_to(SITE)):
                tags = Page(path).tags
                self.assertIn(('meta', {'name': 'referrer', 'content': 'no-referrer'}), tags)
                [(policy_index, policy)] = [(i, a['content']) for i, (t, a) in enumerate(tags)
                                            if t == 'meta' and a.get('http-equiv') == 'Content-Security-Policy']
                directives = [tuple(part.strip().split(' ', 1)) for part in policy.split(';') if part.strip()]
                style_rule = "'self'"
                if path.name == '404.html':
                    [style] = re.findall(r'<style>(.*?)</style>', path.read_text(encoding='utf-8'), re.S)
                    style_rule = "'sha256-" + b64encode(sha256(style.encode()).digest()).decode() + "'"
                expected = [
                    ('default-src', "'none'"), ('base-uri', "'none'"),
                    ('img-src', "'self'"), ('style-src', style_rule),
                ]
                if path == route_file('/contact/'):
                    expected.extend([
                        ('connect-src', 'https://burning-sky-contact.burningsky.workers.dev/contact '
                                        'https://burning-sky-contact-production.burningsky.workers.dev/contact '
                                        'https://challenges.cloudflare.com'),
                        ('form-action', "'none'"),
                        ('script-src', "'self' https://challenges.cloudflare.com"),
                        ('frame-src', 'https://challenges.cloudflare.com'),
                    ])
                else:
                    expected.append(('form-action', "'none'"))
                self.assertCountEqual(directives, expected)
                for i, (tag, attrs) in enumerate(tags):
                    self.assertNotIn(tag, {'iframe', 'embed', 'object', 'base', 'area'})
                    if tag in {'script', 'form'}:
                        self.assertEqual(path, route_file('/contact/'), f'unexpected {tag} on {path.relative_to(SITE)}')
                    self.assertFalse(any(key.lower().startswith('on') for key in attrs))
                    self.assertFalse({'srcset', 'style'} & attrs.keys())
                    if tag == 'meta':
                        self.assertNotEqual((attrs.get('http-equiv') or '').lower(), 'refresh')
                    if tag == 'style':
                        self.assertEqual(path.name, '404.html')
                        self.assertGreater(i, policy_index)
                    resource = attrs.get('src')
                    if tag == 'link' and attrs.get('rel') != 'canonical':
                        self.assertIn(attrs.get('rel'), {'stylesheet', 'icon'})
                        resource = attrs['href']
                    if resource:
                        self.assertGreater(i, policy_index)
                        if tag == 'script':
                            self.assertEqual(resource, '../assets/contact.js')
                        else:
                            self.assertFalse(re.match(r'^(?:[a-z]+:|//)', resource, re.I))
        self.assertNotRegex((SITE / 'assets/site.css').read_text(encoding='utf-8'), r'(?i)@import|\burl\(')

    def assert_published_inventory(self, root):
        paths = list(root.rglob('*'))
        self.assertFalse(any(p.is_symlink() for p in paths), 'published tree contains a symlink')
        expected = PUBLISHED_FILES
        cname = root / 'CNAME'
        if cname in paths:
            self.assertTrue(cname.is_file(), 'CNAME must be a regular file')
            self.assertIn(cname.read_bytes(), (b'burningsky.org', b'burningsky.org\n'))
            expected = expected | {'CNAME'}
        self.assertEqual({p.relative_to(root).as_posix() for p in paths if not p.is_dir()}, expected)

    def test_published_inventory(self):
        self.assert_published_inventory(SITE)

    def test_inventory_allows_only_the_exact_optional_cname(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for name in PUBLISHED_FILES:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            self.assert_published_inventory(root)
            cname = root / 'CNAME'
            for content in (b'burningsky.org', b'burningsky.org\n'):
                cname.write_bytes(content)
                self.assert_published_inventory(root)
            for content in (b'', b'www.burningsky.org', b'BurningSky.org', b' burningsky.org',
                            b'burningsky.org ', b'burningsky.org\t', b'burningsky.org\r\n',
                            b'burningsky.org\n\n', b'burningsky.org\nexample.invalid'):
                with self.subTest(content=content), self.assertRaises(AssertionError):
                    cname.write_bytes(content)
                    self.assert_published_inventory(root)
            cname.write_bytes(b'burningsky.org')
            extra = root / 'unexpected.txt'
            extra.touch()
            with self.assertRaises(AssertionError):
                self.assert_published_inventory(root)
            extra.unlink()
            (root / 'index.html').unlink()
            with self.assertRaises(AssertionError):
                self.assert_published_inventory(root)

    def test_images_exclude_optional_metadata(self):
        for path in sorted((SITE / 'assets').rglob('*')):
            if path.suffix not in {'.png', '.jpg', '.svg'}:
                continue
            with self.subTest(image=path.name):
                data = path.read_bytes()
                if path.suffix == '.png':
                    self.assertTrue(data.startswith(b'\x89PNG\r\n\x1a\n'))
                    offset = 8
                    while offset < len(data):
                        size = int.from_bytes(data[offset:offset + 4], 'big')
                        self.assertIn(data[offset + 4:offset + 8], {b'IHDR', b'IDAT', b'IEND'})
                        offset += 12 + size
                    self.assertEqual(offset, len(data))
                elif path.suffix == '.jpg':
                    self.assertTrue(data.startswith(b'\xff\xd8'))
                    size = None
                    offset = 2
                    while data[offset:offset + 2] != b'\xff\xda':
                        self.assertEqual(data[offset], 0xff)
                        marker = data[offset + 1]
                        self.assertNotEqual(marker, 0xfe, 'unexpected JPEG comment')
                        self.assertFalse(0xe1 <= marker <= 0xef, 'unexpected JPEG application metadata')
                        if marker in {0xc0, 0xc2}:  # Baseline or progressive JPEG frame header.
                            height = int.from_bytes(data[offset + 5:offset + 7], 'big')
                            width = int.from_bytes(data[offset + 7:offset + 9], 'big')
                            size = (width, height)
                        offset += 2 + int.from_bytes(data[offset + 2:offset + 4], 'big')
                    if path.relative_to(SITE).as_posix() == SOCIAL_IMAGE:
                        self.assertEqual(size, SOCIAL_SIZE)
                else:
                    self.assertNotIn(b'<!', data)
                    root = ET.fromstring(data)
                    self.assertEqual(root.tag, '{http://www.w3.org/2000/svg}svg')
                    for element in root.iter():
                        self.assertIn(element.tag, {'{http://www.w3.org/2000/svg}' + tag for tag in ('svg', 'path', 'circle')})
                        self.assertLessEqual(element.attrib.keys(), {
                            'viewBox', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'd', 'cx', 'cy', 'r', 'transform',
                        })
                        self.assertFalse(any('url(' in value.lower() for value in element.attrib.values()))

    def test_public_pages_advertise_the_banner_sharing_card(self):
        width, height = SOCIAL_SIZE
        for route in CANONICAL:
            with self.subTest(route=route):
                tags = Page(route_file(route)).tags
                expected = {
                    'og:type': 'website',
                    'og:site_name': 'Burning Sky',
                    'og:url': ORIGIN + route,
                    'og:image': f'{ORIGIN}/{SOCIAL_IMAGE}',
                    'og:image:type': 'image/jpeg',
                    'og:image:width': str(width),
                    'og:image:height': str(height),
                    'og:image:alt': 'A skydiver under an open parachute above Black Rock City',
                }
                for key, value in expected.items():
                    self.assertEqual([a.get('content') for t, a in tags if t == 'meta' and a.get('property') == key],
                                     [value], key)
                for key in ('og:title', 'og:description'):
                    [value] = [a.get('content') for t, a in tags if t == 'meta' and a.get('property') == key]
                    self.assertTrue(value.strip(), key)
                self.assertIn(('meta', {'name': 'twitter:card', 'content': 'summary_large_image'}), tags)

    def test_season_status_is_not_a_stale_registration_ad(self):
        self.assertTrue(route_file('/').is_file(), 'missing home page')
        self.assertIn('Registration is not yet open for 2027', route_file('/').read_text(encoding='utf-8'))
        for path in SITE.rglob('*.html'):
            self.assertNotRegex(path.read_text(encoding='utf-8'), r'(?i)2026 applications are open|href="https://reg\.burningsky\.org')

    def test_contact_form_posts_required_fields_and_turnstile_token(self):
        self.assertTrue(route_file('/contact/').is_file(), 'missing Contact page')
        contact = route_file('/contact/')
        tags = Page(contact).tags
        forms = [attrs for tag, attrs in tags if tag == 'form']
        self.assertEqual(len(forms), 1)
        self.assertNotIn('action', forms[0])
        self.assertNotIn('method', forms[0])
        self.assertEqual(forms[0].get('aria-labelledby'), 'form-title')
        self.assertEqual(forms[0].get('aria-describedby'), 'security-note')
        inputs = {attrs.get('name'): attrs for tag, attrs in tags if tag == 'input'}
        self.assertEqual(set(inputs), {'name', 'email', 'faq_acknowledged'})
        self.assertEqual(inputs['name'].get('type'), 'text')
        self.assertEqual(inputs['name'].get('maxlength'), '100')
        self.assertIn('required', inputs['name'])
        self.assertEqual(inputs['email'].get('type'), 'email')
        self.assertEqual(inputs['email'].get('maxlength'), '254')
        self.assertIn('required', inputs['email'])
        self.assertEqual(inputs['faq_acknowledged'].get('type'), 'checkbox')
        self.assertEqual(inputs['faq_acknowledged'].get('value'), 'yes')
        self.assertIn('required', inputs['faq_acknowledged'])
        self.assertEqual([attrs for tag, attrs in tags if tag == 'textarea'], [
            {'name': 'message', 'rows': '4', 'maxlength': '3000', 'required': None},
        ])
        self.assertFalse(any('disabled' in attrs for tag, attrs in tags if tag in {'fieldset', 'input', 'textarea'}))
        widgets = [attrs for tag, attrs in tags if tag == 'div' and 'cf-turnstile' in (attrs.get('class') or '').split()]
        self.assertEqual(widgets, [{
            'class': 'cf-turnstile',
            'data-size': 'flexible',
            'data-action': 'contact',
        }])
        self.assertEqual([attrs for tag, attrs in tags if tag == 'script'], [
            {'src': '../assets/contact.js', 'defer': None},
        ])
        self.assertEqual([attrs for tag, attrs in tags if tag == 'button'], [{'type': 'submit', 'disabled': None}])
        statuses = [attrs for tag, attrs in tags if attrs.get('id') == 'security-status']
        self.assertEqual(len(statuses), 1)
        self.assertEqual(statuses[0].get('role'), 'status')
        self.assertEqual(statuses[0].get('aria-live'), 'polite')
        self.assertEqual(statuses[0].get('aria-atomic'), 'true')
        script = (SITE / 'assets/contact.js').read_text(encoding='utf-8')
        self.assertIn('https://burning-sky-contact.burningsky.workers.dev/contact', script)
        self.assertIn('https://burning-sky-contact-production.burningsky.workers.dev/contact', script)
        self.assertIn('0x4AAAAAAG3Ifu6IrqiWVPH5', script)
        self.assertIn('0x4AAAAAAG4Fz1HDYcP_lC69', script)
        self.assertIn('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', script)
        self.assertIn('window.turnstile.render', script)
        self.assertIn('window.turnstile.reset(widgetId)', script)
        self.assertIn("credentials: 'omit'", script)
        self.assertIn("redirect: 'error'", script)
        self.assertIn('AbortSignal.timeout(20000)', script)
        for path in SITE.rglob('*'):
            if path.suffix in {'.html', '.css', '.js', '.xml', '.txt'}:
                text = path.read_text(encoding='utf-8')
                self.assertNotRegex(text, r'(?i)Formspree')
                match = re.search(r'(?i)mailto:|\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b', text)
                self.assertFalse(bool(match), f'{path.relative_to(SITE)} must not contain a direct email address')

    def test_privacy_discloses_worker_sendgrid_and_cloudflare_processing(self):
        path = route_file('/privacy/')
        text = path.read_text(encoding='utf-8')
        self.assertIn('<h2>Contact form and security checks</h2>', text)
        self.assertRegex(text, r'(?is)camp-operated Cloudflare Worker.{0,300}process(?:es)? your name, email address, FAQ acknowledgment, and message')
        self.assertRegex(text, r'(?is)SendGrid.{0,200}send a notification to Burning Sky')
        self.assertRegex(text, r'(?is)Cloudflare Turnstile.{0,300}browser information.{0,200}abuse')
        self.assertNotRegex(text, r'(?i)Formspree')
        hrefs = {attrs.get('href') for tag, attrs in Page(path).tags if tag == 'a'}
        self.assertIn('https://www.twilio.com/en-us/legal/privacy', hrefs)
        self.assertIn('https://www.cloudflare.com/privacypolicy/', hrefs)

    def test_sitemap_and_robots_match_public_canonicals(self):
        self.assertTrue((SITE / 'sitemap.xml').is_file(), 'missing sitemap')
        urls = [node.text for node in ET.parse(SITE / 'sitemap.xml').findall('.//{*}loc')]
        self.assertCountEqual(urls, [ORIGIN + route for route in CANONICAL])
        self.assertIn('Sitemap: ' + ORIGIN + '/sitemap.xml', (SITE / 'robots.txt').read_text(encoding='utf-8'))

    def test_pages_support_root_and_github_preview_subdirectory(self):
        for route in CANONICAL + LEGACY:
            with self.subTest(route=route):
                path = route_file(route)
                self.assertTrue(path.is_file(), f'missing route: {route}')
                tags = Page(path).tags
                self.assertEqual(sum(tag == 'h1' for tag, _ in tags), 1)
                ids = [attrs['id'] for _, attrs in tags if 'id' in attrs]
                self.assertEqual(len(ids), len(set(ids)), 'duplicate HTML ID')
                self.assertEqual([a.get('href') for t, a in tags if t == 'link' and a.get('rel') == 'canonical'],
                                 [ORIGIN + route] if route in CANONICAL else [])
                if route in LEGACY:
                    self.assertIn(('meta', {'name': 'robots', 'content': 'noindex,follow'}), tags)
                for tag, attrs in tags:
                    if tag == 'img':
                        self.assertIn('alt', attrs)
                    if tag == 'script':
                        self.assertEqual(route, '/contact/')
                        self.assertEqual(attrs.get('src'), '../assets/contact.js')
                    for key in ('href', 'src'):
                        if key not in attrs:
                            continue
                        value = attrs[key]
                        self.assertNotRegex(value, re.compile(r'^http:|/(?:wp-includes|wp-content|wp-admin)/', re.I))
                        parsed = urlsplit(value)
                        if parsed.scheme or parsed.netloc:
                            continue
                        for prefix in ('/', '/web/'):
                            target = urlsplit(urljoin('https://preview.invalid' + prefix.rstrip('/') + route, value))
                            self.assertTrue(target.path.startswith(prefix), f'{route}: {value} escapes {prefix}')
                            file = SITE / unquote(target.path.removeprefix(prefix))
                            if file.is_dir():
                                file /= 'index.html'
                            self.assertTrue(file.is_file(), f'{route}: missing target {value}')
                            if target.fragment:
                                self.assertIn(unquote(target.fragment), [a.get('id') for _, a in Page(file).tags])


if __name__ == '__main__':
    unittest.main()
