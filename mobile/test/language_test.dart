import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herebee/core/recent_rooms.dart';
import 'package:herebee/core/storage.dart';
import 'package:herebee/features/room/room_controller.dart';
import 'package:herebee/features/room/room_screen.dart';
import 'package:herebee/features/sheets/sheets.dart';
import 'package:herebee/l10n/app_localizations.dart';
import 'package:herebee/main.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _secret = 'ByxRdpvA5QovVHmew-gNMld8ocbrEDVaf6TJ7hM4XYI';

Future<RecentRooms> _remembered() async {
  final recent = RecentRooms(MemorySecretStore());
  await recent.touch(_secret, roomId: 'room');
  return recent;
}

class _RecordingHttp extends HttpOverrides {
  final List<String> paths = [];

  @override
  HttpClient createHttpClient(SecurityContext? context) => _RecordingClient(paths);
}

class _RecordingClient implements HttpClient {
  _RecordingClient(this.paths);

  final List<String> paths;

  @override
  Future<HttpClientRequest> getUrl(Uri url) {
    paths.add(url.path);
    throw const SocketException('offline');
  }

  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) => getUrl(url);

  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 5; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('the language is stored, restored and cleared again', () async {
    final storage = await Storage.open(device: MemorySecretStore());
    expect(storage.language, isNull);
    await storage.setLanguage(const Locale('fr'));
    expect(storage.languageListenable.value, const Locale('fr'));
    expect((await Storage.open(device: MemorySecretStore())).language, const Locale('fr'));
    await storage.setLanguage(null);
    expect(storage.languageListenable.value, isNull);
    expect((await SharedPreferences.getInstance()).containsKey('herebee.language'), isFalse);
  });

  test('an unknown stored language means automatic', () async {
    SharedPreferences.setMockInitialValues({'herebee.language': 'pl'});
    expect((await Storage.open(device: MemorySecretStore())).language, isNull);
  });

  testWidgets('automatic follows the device, falls back to English, and a choice overrides it', (tester) async {
    addTearDown(tester.platformDispatcher.clearLocalesTestValue);
    tester.platformDispatcher.localesTestValue = const [Locale('pl', 'PL')];
    final storage = await Storage.open(device: MemorySecretStore());
    await tester.pumpWidget(HereBeeApp(storage: storage, recent: await _remembered()));
    await settle(tester);
    String shown() => L.of(tester.element(find.byType(Scaffold).first)).localeName;
    expect(shown(), 'en');

    tester.platformDispatcher.localesTestValue = const [Locale('pl', 'PL'), Locale('it', 'IT')];
    await settle(tester);
    expect(shown(), 'it');

    await storage.setLanguage(const Locale('de'));
    await settle(tester);
    expect(shown(), 'de');

    await storage.setLanguage(null);
    await settle(tester);
    expect(shown(), 'it');
  });

  testWidgets('the settings sheet switches the language while it is open', (tester) async {
    final storage = await Storage.open(device: MemorySecretStore());
    final controller =
        RoomController(secret: _secret, storage: storage, languageCode: 'en', youSuffix: '(you)');
    await controller.init();
    addTearDown(controller.dispose);
    await tester.pumpWidget(ValueListenableBuilder<Locale?>(
      valueListenable: storage.languageListenable,
      builder: (context, locale, _) => MaterialApp(
        locale: locale,
        localizationsDelegates: L.localizationsDelegates,
        supportedLocales: L.supportedLocales,
        theme: themeFor(MapThemePref.auto),
        home: Builder(
          builder: (context) => TextButton(
            onPressed: () => showInfoSheet(context, controller: controller),
            child: const Text('open'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('Language'), findsOneWidget);
    for (final name in ['Automatic', 'Deutsch', 'English', 'Español', 'Français', 'Italiano', 'Português']) {
      expect(find.text(name), findsWidgets, reason: name);
    }

    await tester.ensureVisible(find.byKey(const ValueKey('language-de')));
    await tester.tap(find.byKey(const ValueKey('language-de')));
    await tester.pumpAndSettle();
    expect(find.text('Sprache'), findsOneWidget);
    expect(storage.language, const Locale('de'));
  });

  test('a joined room takes over the new language for generated names', () async {
    final controller = RoomController(
      secret: _secret,
      storage: await Storage.open(device: MemorySecretStore()),
      languageCode: 'en',
      youSuffix: '(you)',
    );
    addTearDown(controller.dispose);
    await controller.init();
    var notified = 0;
    controller.addListener(() => notified++);
    final self = controller.selfSeed!;
    final english = controller.resolveName(self);
    controller.setLanguage(languageCode: 'de', youSuffix: '(du)');
    expect(controller.resolveName(self), isNot(english));
    expect(controller.resolveName(self), endsWith('(du)'));
    expect(notified, 1);
  });

  testWidgets('an open room takes over a new language, including its map labels', (tester) async {
    final http = _RecordingHttp();
    final before = HttpOverrides.current;
    HttpOverrides.global = http;
    addTearDown(() => HttpOverrides.global = before);
    final storage = await Storage.open(device: MemorySecretStore());
    await storage.setLanguage(const Locale('en'));
    await tester.pumpWidget(HereBeeApp(storage: storage));
    for (var i = 0; i < 50 && find.byType(RoomScreen).evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump(const Duration(milliseconds: 20));
    }
    final controller = tester.widget<RoomScreen>(find.byType(RoomScreen)).controller;
    expect(controller.languageCode, 'en');
    expect(http.paths.last, endsWith('/en.json'));

    await storage.setLanguage(const Locale('de'));
    await settle(tester);
    expect(controller.languageCode, 'de');
    expect(controller.youSuffix, '(du)');
    await tester.pump(const Duration(seconds: 11));
    expect(http.paths.last, endsWith('/de.json'));

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 1));
  });
}
