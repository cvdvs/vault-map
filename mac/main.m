// Vault Map — a native window around the map. It starts the local server when it opens
// and stops it when it quits. The server listens on this Mac only.
//
// obsidian:// links go to Obsidian. Web links inside a note open in the default browser,
// so the app's own window only ever talks to 127.0.0.1.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static NSString *const kAddress = @"http://127.0.0.1:4620/";
static const NSTimeInterval kPatience = 10;

static NSColor *groundFor(NSString *look) {
    return [look isEqual:@"plate"]
        ? [NSColor colorWithSRGBRed:0xe8/255.0 green:0xe2/255.0 blue:0xd4/255.0 alpha:1]
        : [NSColor colorWithSRGBRed:0x08/255.0 green:0x09/255.0 blue:0x0a/255.0 alpha:1];
}

@interface VMDelegate : NSObject <NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property (strong) NSWindow *window;
@property (strong) WKWebView *webView;
@property (strong) NSTask *server;
@property (strong) NSDate *started;
@property BOOL toldUser;
@end

@implementation VMDelegate

- (void)applyLook:(NSString *)look {
    self.window.backgroundColor = groundFor(look);
    self.window.appearance = [NSAppearance appearanceNamed:
        [look isEqual:@"plate"] ? NSAppearanceNameAqua : NSAppearanceNameDarkAqua];
    [[NSUserDefaults standardUserDefaults] setObject:look forKey:@"VMLook"];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if ([message.name isEqual:@"look"] && [message.body isKindOfClass:[NSString class]]) [self applyLook:message.body];
}

- (void)startServer {
    NSBundle *bundle = [NSBundle mainBundle];
    NSString *logPath = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Logs/Vault Map.log"];
    [[NSFileManager defaultManager] createFileAtPath:logPath contents:nil attributes:nil];
    NSFileHandle *log = [NSFileHandle fileHandleForWritingAtPath:logPath];

    NSMutableDictionary *env = [[[NSProcessInfo processInfo] environment] mutableCopy];
    env[@"VAULT_MAP_APP"] = @"1";
    env[@"VAULT_MAP_PORT"] = @"4620"; // the window loads kAddress, so the app ignores "port" in the config

    self.server = [NSTask new];
    self.server.executableURL = [bundle URLForAuxiliaryExecutable:@"vault-map-node"];
    self.server.arguments = @[[bundle.resourcePath stringByAppendingPathComponent:@"app/scripts/serve.mjs"]];
    self.server.environment = env;
    self.server.standardOutput = log;
    self.server.standardError = log;
    NSError *error = nil;
    if (![self.server launchAndReturnError:&error]) NSLog(@"server failed to start: %@", error);
}

// The window is up at once; the map loads the moment the server answers.
- (void)waitForServer {
    NSURL *status = [NSURL URLWithString:[kAddress stringByAppendingString:@"api/status"]];
    NSURLRequest *request = [NSURLRequest requestWithURL:status cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:1];
    [[[NSURLSession sharedSession] dataTaskWithRequest:request
                                     completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!error && ((NSHTTPURLResponse *)response).statusCode == 200) {
                [self.webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:kAddress]]];
                return;
            }
            // The first launch after an update can take a while. Say so, and keep trying.
            if (!self.toldUser && [[NSDate date] timeIntervalSinceDate:self.started] > kPatience) {
                self.toldUser = YES;
                [self.webView loadHTMLString:@"<body style='font:15px sans-serif;background:#08090a;color:#e9e6df;padding:40px'>"
                    "Vault Map is still starting. If this doesn't clear, the details are in ~/Library/Logs/Vault Map.log.</body>" baseURL:nil];
            }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.05 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{ [self waitForServer]; });
        });
    }] resume];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
                                                     decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = action.request.URL;
    BOOL local = [url.host isEqual:@"127.0.0.1"] || [url.scheme isEqual:@"about"];
    if (local) { decisionHandler(WKNavigationActionPolicyAllow); return; }
    [[NSWorkspace sharedWorkspace] openURL:url];
    decisionHandler(WKNavigationActionPolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
                                               forNavigationAction:(WKNavigationAction *)action
                                                    windowFeatures:(WKWindowFeatures *)features {
    if (action.request.URL) [[NSWorkspace sharedWorkspace] openURL:action.request.URL];
    return nil;
}

- (void)reloadMap:(id)sender { [self.webView reload]; }

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    NSRect visible = [NSScreen mainScreen].visibleFrame;
    NSRect frame = NSInsetRect(visible, MAX(0, (visible.size.width - 1500) / 2), MAX(0, (visible.size.height - 950) / 2));
    NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable;
    self.window = [[NSWindow alloc] initWithContentRect:frame styleMask:style backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"Vault Map";
    self.window.titlebarAppearsTransparent = YES;
    self.window.minSize = NSMakeSize(900, 600);
    [self applyLook:[[NSUserDefaults standardUserDefaults] stringForKey:@"VMLook"] ?: @"atlas"];

    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    [config.userContentController addScriptMessageHandler:self name:@"look"];
    self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    [self.webView setValue:@NO forKey:@"drawsBackground"];
    [self.window.contentView addSubview:self.webView];

    [self.window setFrameAutosaveName:@"VaultMapMain"];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];

    self.started = [NSDate date];
    [self startServer];
    [self waitForServer];
}

- (void)applicationWillTerminate:(NSNotification *)note {
    if (self.server.running) [self.server terminate];
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)app { return YES; }
- (BOOL)applicationSupportsSecureRestorableState:(NSApplication *)app { return YES; }

@end

static void buildMenu(void) {
    NSMenu *bar = [NSMenu new];

    NSMenuItem *appItem = [NSMenuItem new];
    [bar addItem:appItem];
    NSMenu *appMenu = [NSMenu new];
    [appMenu addItemWithTitle:@"Hide Vault Map" action:@selector(hide:) keyEquivalent:@"h"];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"Quit Vault Map" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = appMenu;

    // Without these, copy and paste don't reach the search box.
    NSMenuItem *editItem = [NSMenuItem new];
    [bar addItem:editItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
    [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;

    NSMenuItem *viewItem = [NSMenuItem new];
    [bar addItem:viewItem];
    NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"View"];
    [viewMenu addItemWithTitle:@"Reload Map" action:@selector(reloadMap:) keyEquivalent:@"r"];
    [viewMenu addItemWithTitle:@"Enter Full Screen" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    viewItem.submenu = viewMenu;

    NSMenuItem *windowItem = [NSMenuItem new];
    [bar addItem:windowItem];
    NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:@"Window"];
    [windowMenu addItemWithTitle:@"Close" action:@selector(performClose:) keyEquivalent:@"w"];
    [windowMenu addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    windowItem.submenu = windowMenu;

    [NSApp setMainMenu:bar];
}

int main(void) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        app.activationPolicy = NSApplicationActivationPolicyRegular;
        buildMenu();
        VMDelegate *delegate = [VMDelegate new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
