//
//  ObjCSupport.m — see ObjCSupport.h.
//
#import "ObjCSupport.h"
#import <UIKit/UIKit.h>
#import <XCTest/XCTest.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <notify.h>
#import <stdatomic.h>
#import <ImageIO/ImageIO.h>

NSError * _Nullable ICRunCatching(void (^block)(void)) {
    @try {
        block();
        return nil;
    }
    @catch (NSException *exception) {
        NSString *message = exception.reason ?: exception.name ?: @"XCUITest exception";
        return [NSError errorWithDomain:@"InterceptorRunner"
                                   code:1
                               userInfo:@{ NSLocalizedDescriptionKey: message }];
    }
}

// ── foreground app detection (private XCTest accessibility client) ────────────
//
// Path confirmed on iOS 26 / Xcode 26:
//   [XCUIDevice sharedDevice].accessibilityInterface  → XCAXClient_iOS
//        -activeForegroundApplications                → [XCAccessibilityElement] (pid each)
//   [XCUIDevice sharedDevice].applicationMonitor      → XCUIApplicationMonitor
//        -applicationProcessWithPID:                  → XCUIApplicationProcess (.bundleID, .foreground)

static id ICCall(id obj, NSString *selName) {
    if (!obj) return nil;
    SEL sel = NSSelectorFromString(selName);
    if (![obj respondsToSelector:sel]) return nil;
    return ((id(*)(id, SEL))objc_msgSend)(obj, sel);
}

static id ICSharedDevice(void) {
    Class devCls = NSClassFromString(@"XCUIDevice");
    if (!devCls) return nil;
    return ((id(*)(id, SEL))objc_msgSend)((id)devCls, NSSelectorFromString(@"sharedDevice"));
}

NSString * _Nullable ICApplicationBundleID(id application) {
    id value = ICCall(application, @"bundleID");
    return [value isKindOfClass:NSString.class] ? value : nil;
}

NSError * _Nullable ICInvokeVoid(id object, NSString *selector) {
    SEL sel = NSSelectorFromString(selector);
    if (![object respondsToSelector:sel]) return [NSError errorWithDomain:@"InterceptorRunner" code:198 userInfo:@{NSLocalizedDescriptionKey: [@"unsupported XCTest selector: " stringByAppendingString:selector]}];
    return ICRunCatching(^{ ((void(*)(id, SEL))objc_msgSend)(object, sel); });
}

NSDictionary * _Nullable ICVoiceOverAction(NSString *action, NSError **error) {
    id service = ICCall(ICSharedDevice(), @"voiceOverService");
    if (!service) { if (error) *error = [NSError errorWithDomain:@"InterceptorRunner" code:198 userInfo:@{NSLocalizedDescriptionKey: @"VoiceOver service unavailable"}]; return nil; }
    SEL enabled = NSSelectorFromString(@"isEnabled");
    if ([action isEqualToString:@"status"]) return @{@"enabled": @([service respondsToSelector:enabled] && ((BOOL(*)(id,SEL))objc_msgSend)(service, enabled))};
    NSDictionary *names = @{@"enable": @"enableAndReturnError:", @"disable": @"disableAndReturnError:", @"next": @"moveForwardAndReturnError:", @"previous": @"moveBackwardAndReturnError:", @"in": @"moveInAndReturnError:", @"out": @"moveOutAndReturnError:", @"speech": @"currentSpeechAndReturnError:"};
    NSString *name = names[action];
    SEL sel = name ? NSSelectorFromString(name) : NULL;
    if (!sel || ![service respondsToSelector:sel]) { if (error) *error = [NSError errorWithDomain:@"InterceptorRunner" code:198 userInfo:@{NSLocalizedDescriptionKey: @"unsupported VoiceOver action"}]; return nil; }
    if ([action isEqualToString:@"enable"] || [action isEqualToString:@"disable"]) {
        if (!((BOOL(*)(id,SEL,NSError **))objc_msgSend)(service, sel, error)) return nil;
        return @{@"enabled": @(((BOOL(*)(id,SEL))objc_msgSend)(service, enabled))};
    }
    id output = ((id(*)(id,SEL,NSError **))objc_msgSend)(service, sel, error);
    if (!output) return nil;
    return @{@"utterance": ICCall(output, @"utterance") ?: @""};
}

/// Combine both sources. The monitor still knows about apps missing from AX.
static void ICCollectForeground(id collection, NSMutableSet<NSString *> *bundles) {
    if ([collection isKindOfClass:NSDictionary.class]) collection = [collection allValues];
    if (![collection conformsToProtocol:@protocol(NSFastEnumeration)]) return;
    SEL fgSel = NSSelectorFromString(@"foreground");
    for (id proc in collection) {
        NSString *bid = ICApplicationBundleID(proc);
        if (!bid.length || [bid hasPrefix:@"com.interceptor.InterceptorRunner"]) continue;
        if ([bid isEqualToString:@"com.apple.DocumentManager.DockFolderViewService"]) continue;
        if ([proc respondsToSelector:fgSel] && ((BOOL(*)(id, SEL))objc_msgSend)(proc, fgSel)) {
            [bundles addObject:bid];
        }
    }
}

NSString * _Nullable ICActiveApplicationBundleID(void) {
    id dev = ICSharedDevice();
    id axClient = ICCall(dev, @"accessibilityInterface");
    id monitor = ICCall(dev, @"applicationMonitor");
    if (!monitor) return nil;
    SEL pidSel = NSSelectorFromString(@"processIdentifier");
    SEL procSel = NSSelectorFromString(@"applicationProcessWithPID:");
    NSString *home = @"com.apple.springboard";
    NSString *call = @"com.apple.InCallService";

    for (int attempt = 0; attempt < 5; attempt++) {
        // iOS 26 populates activeApplications only after this warm-up.
        (void)ICCall(axClient, @"activeForegroundApplications");
        id apps = ICCall(axClient, @"activeApplications");
        NSMutableArray *procs = [NSMutableArray array];
        if ([apps conformsToProtocol:@protocol(NSFastEnumeration)] && [monitor respondsToSelector:procSel]) {
            for (id el in apps) {
                if (![el respondsToSelector:pidSel]) continue;
                pid_t pid = ((pid_t(*)(id, SEL))objc_msgSend)(el, pidSel);
                if (pid <= 0) continue;
                id proc = ((id(*)(id, SEL, pid_t))objc_msgSend)(monitor, procSel, pid);
                if (proc) [procs addObject:proc];
            }
        }
        NSMutableSet *bundles = [NSMutableSet set];
        ICCollectForeground(procs, bundles);
        ICCollectForeground(ICCall(monitor, @"launchedApplications"), bundles);
        BOOL hasCall = [bundles containsObject:call];
        BOOL hasHome = [bundles containsObject:home];
        [bundles removeObject:home];
        [bundles removeObject:call];
        if (bundles.count == 1) return bundles.anyObject;
        if (!bundles.count) {
            // iOS 27 keeps the service foreground even after a call ends.
            if (hasCall) {
                XCUIApplication *service = [[XCUIApplication alloc] initWithBundleIdentifier:call];
                for (XCUIElement *button in service.buttons.allElementsBoundByIndex) {
                    if (button.isHittable) return call;
                }
            }
            if (hasHome) return home;
            // Home may have no foreground flag. The first icon can be on another page.
            XCUIApplication *board = [[XCUIApplication alloc] initWithBundleIdentifier:home];
            for (XCUIElement *icon in board.icons.allElementsBoundByIndex.reverseObjectEnumerator) {
                if (icon.isHittable) return home;
            }
        }
        if (attempt < 4) usleep(100000);
    }
    return nil;
}

static NSString *ICMethodsMatching(Class cls, NSArray<NSString *> *needles) {
    if (!cls) return @"";
    NSMutableArray *hits = [NSMutableArray array];
    unsigned int n = 0;
    Method *methods = class_copyMethodList(cls, &n);
    for (unsigned i = 0; i < n; i++) {
        NSString *name = NSStringFromSelector(method_getName(methods[i]));
        NSString *lower = name.lowercaseString;
        for (NSString *needle in needles) {
            if ([lower containsString:needle]) { [hits addObject:name]; break; }
        }
    }
    free(methods);
    return [hits componentsJoinedByString:@","];
}

NSString * _Nullable ICActiveApplicationDebug(void) {
    id dev = ICSharedDevice();
    id monitor = ICCall(dev, @"applicationMonitor");
    if (!monitor) return @"no monitor";
    id launched = ICCall(monitor, @"launchedApplications");
    NSArray *procs = nil;
    if ([launched isKindOfClass:NSDictionary.class]) procs = [(NSDictionary *)launched allValues];
    else if ([launched conformsToProtocol:@protocol(NSFastEnumeration)]) procs = launched;
    SEL fgSel = NSSelectorFromString(@"foreground");
    NSMutableString *out = [NSMutableString stringWithFormat:@"launched(cls=%@,n=%lu): ",
                            NSStringFromClass([launched class]), (unsigned long)(procs ? procs.count : 0)];
    for (id proc in (procs ?: @[])) {
        id bid = ICCall(proc, @"bundleID");
        BOOL fg = [proc respondsToSelector:fgSel] ? ((BOOL(*)(id, SEL))objc_msgSend)(proc, fgSel) : NO;
        [out appendFormat:@"{%@ fg=%d}", bid ?: @"nil", fg];
    }
    return out;
}

// ── issue #244: lock state + hardware button events ──────────────────────────────

NSNumber * _Nullable ICScreenLockState(void) {
    int token = 0;
    if (notify_register_check("com.apple.springboard.lockstate", &token) != NOTIFY_STATUS_OK) return nil;
    uint64_t state = 0;
    uint32_t result = notify_get_state(token, &state);
    notify_cancel(token);
    return result == NOTIFY_STATUS_OK ? @(state != 0) : nil;
}

BOOL ICIsScreenLocked(void) {
    return ICScreenLockState().boolValue;
}

static NSError *ICEventError(NSString *message) {
    return [NSError errorWithDomain:@"InterceptorRunner" code:2 userInfo:@{ NSLocalizedDescriptionKey: message }];
}

NSError * _Nullable ICPerformDeviceEvent(unsigned int page, unsigned int usage, double duration) {
    Class eventClass = NSClassFromString(@"XCDeviceEvent");
    id device = ICSharedDevice();
    if (!eventClass || !device) return ICEventError(@"XCDeviceEvent is unavailable in this XCTest");
    SEL make = NSSelectorFromString(@"deviceEventWithPage:usage:duration:");
    if (![eventClass respondsToSelector:make]) return ICEventError(@"XCDeviceEvent lacks deviceEventWithPage:usage:duration:");
    id event = ((id(*)(id, SEL, unsigned int, unsigned int, double))objc_msgSend)((id)eventClass, make, page, usage, duration);
    if (!event) return ICEventError(@"XCDeviceEvent could not be created");
    SEL perform = NSSelectorFromString(@"performDeviceEvent:error:");
    if (![device respondsToSelector:perform]) return ICEventError(@"XCUIDevice lacks performDeviceEvent:error:");
    NSError *error = nil;
    BOOL ok = ((BOOL(*)(id, SEL, id, NSError **))objc_msgSend)(device, perform, event, &error);
    if (!ok) return error ?: ICEventError(@"performDeviceEvent failed");
    return nil;
}

// ── multi-touch synthesis (private XCSynthesizedEventRecord) ─────────────────
//
// One record, one XCPointerEventPath per finger, absolute time offsets, dispatched
// through the record's own synthesizeWithError:. Selectors are looked up by name
// and verified before use so an SDK that drops one produces a named error.

static NSError *ICGestureError(NSString *message) {
    return [NSError errorWithDomain:@"InterceptorRunner" code:3 userInfo:@{ NSLocalizedDescriptionKey: message }];
}

long long ICApplicationInterfaceOrientation(id application) {
    SEL sel = NSSelectorFromString(@"interfaceOrientation");
    if (![application respondsToSelector:sel]) return 0;
    return ((long long(*)(id, SEL))objc_msgSend)(application, sel);
}

NSError * _Nullable ICSynthesizeGesture(NSArray<NSArray<NSDictionary<NSString *, NSNumber *> *> *> *paths, id application, long long orientation) {
    Class recordClass = NSClassFromString(@"XCSynthesizedEventRecord");
    Class pathClass = NSClassFromString(@"XCPointerEventPath");
    if (!recordClass || !pathClass) {
        return ICGestureError(@"multi-touch unavailable: XCSynthesizedEventRecord or XCPointerEventPath is missing from this XCTest");
    }
    SEL initRecord = NSSelectorFromString(@"initWithName:interfaceOrientation:");
    SEL initPath = NSSelectorFromString(@"initForTouchAtPoint:offset:");
    SEL move = NSSelectorFromString(@"moveToPoint:atOffset:");
    SEL lift = NSSelectorFromString(@"liftUpAtOffset:");
    SEL addPath = NSSelectorFromString(@"addPointerEventPath:");
    SEL synthesize = NSSelectorFromString(@"synthesizeWithError:");
    struct { Class cls; SEL sel; NSString *name; } required[] = {
        { recordClass, initRecord, @"initWithName:interfaceOrientation:" },
        { pathClass, initPath, @"initForTouchAtPoint:offset:" },
        { pathClass, move, @"moveToPoint:atOffset:" },
        { pathClass, lift, @"liftUpAtOffset:" },
        { recordClass, addPath, @"addPointerEventPath:" },
        { recordClass, synthesize, @"synthesizeWithError:" },
    };
    for (size_t i = 0; i < sizeof(required) / sizeof(required[0]); i++) {
        if (![required[i].cls instancesRespondToSelector:required[i].sel]) {
            return ICGestureError([NSString stringWithFormat:@"multi-touch unavailable: %@ lacks %@",
                                   NSStringFromClass(required[i].cls), required[i].name]);
        }
    }

    // The target pid comes from the foreground XCUIApplication when a private
    // accessor exists (no target otherwise). Live finding on a landscape game: the
    // record delivers touches in portrait screen space whatever orientation it is
    // built with, so the caller passes portrait points and the record is built
    // with the orientation it asks for.
    id record = ((id(*)(id, SEL, id, long long))objc_msgSend)([recordClass alloc], initRecord, @"interceptor-gesture", orientation);
    if (!record) return ICGestureError(@"multi-touch: could not create the event record");
    SEL setTarget = NSSelectorFromString(@"setTargetProcessID:");
    for (NSString *pidName in @[@"processID", @"processIdentifier"]) {
        SEL pidSel = NSSelectorFromString(pidName);
        if (![application respondsToSelector:pidSel] || ![record respondsToSelector:setTarget]) continue;
        long long pid = ((long long(*)(id, SEL))objc_msgSend)(application, pidSel);
        if (pid > 0) { ((void(*)(id, SEL, long long))objc_msgSend)(record, setTarget, pid); break; }
    }

    for (NSArray<NSDictionary<NSString *, NSNumber *> *> *samples in paths) {
        NSDictionary<NSString *, NSNumber *> *first = samples.firstObject;
        if (!first) return ICGestureError(@"multi-touch: a finger has no samples");
        CGPoint start = CGPointMake(first[@"x"].doubleValue, first[@"y"].doubleValue);
        id path = ((id(*)(id, SEL, CGPoint, double))objc_msgSend)([pathClass alloc], initPath, start, first[@"t"].doubleValue);
        if (!path) return ICGestureError(@"multi-touch: could not create a pointer path");
        for (NSUInteger i = 1; i < samples.count; i++) {
            NSDictionary<NSString *, NSNumber *> *s = samples[i];
            ((void(*)(id, SEL, CGPoint, double))objc_msgSend)(path, move, CGPointMake(s[@"x"].doubleValue, s[@"y"].doubleValue), s[@"t"].doubleValue);
        }
        ((void(*)(id, SEL, double))objc_msgSend)(path, lift, samples.lastObject[@"t"].doubleValue);
        ((void(*)(id, SEL, id))objc_msgSend)(record, addPath, path);
    }

    NSError *error = nil;
    BOOL ok = ((BOOL(*)(id, SEL, NSError **))objc_msgSend)(record, synthesize, &error);
    if (!ok) return error ?: ICGestureError(@"multi-touch: synthesizeWithError: returned false");
    return nil;
}

// ── frame capture for the stream loop ────────────────────────────────────────
//
// Lives here rather than in Swift because the Xcode 26 SDK marks XCUIScreen and
// XCUIScreenshot @MainActor; the stream loop runs on a background queue so verbs
// keep dispatching on the main thread while frames flow. That mark is Swift-side
// isolation: the screenshot is a synchronous proxy round trip that runs on any
// thread, and this loop has captured thousands of frames from its own queue while
// click, tree, and gesture verbs ran on main. Dispatching each 100 to 500 ms
// capture to main would hold the main thread most of the time and starve them.

NSData * _Nullable ICCaptureScreenJPEG(double scale, double quality, CGSize * _Nullable outPixels, double * _Nullable captureMs, double * _Nullable encodeMs) {
    CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
    if (scale == 1.0) {
        @try {
            Class cls = NSClassFromString(@"XCTImageEncoding");
            SEL make = NSSelectorFromString(@"initWithUniformTypeIdentifier:compressionQuality:");
            SEL capture = NSSelectorFromString(@"screenshotWithPreferredEncoding:rect:error:");
            id screen = XCUIScreen.mainScreen;
            if ([cls instancesRespondToSelector:make] && [screen respondsToSelector:capture]) {
                id encoding = ((id(*)(id,SEL,id,double))objc_msgSend)([cls alloc], make, @"public.jpeg", quality);
                NSError *error = nil;
                id shot = ((id(*)(id,SEL,id,CGRect,NSError **))objc_msgSend)(screen, capture, encoding, CGRectNull, &error);
                // This private selector returns XCTImage, unlike public screenshot's XCUIScreenshot.
                id data = ICCall(shot, @"data");
                if (!error && [data isKindOfClass:NSData.class] && [data length] > 2 && ((const unsigned char *)[data bytes])[0] == 0xff && ((const unsigned char *)[data bytes])[1] == 0xd8) {
                    CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
                    NSDictionary *properties = source ? CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL)) : nil;
                    if (source) CFRelease(source);
                    double width = [properties[(__bridge NSString *)kCGImagePropertyPixelWidth] doubleValue];
                    double height = [properties[(__bridge NSString *)kCGImagePropertyPixelHeight] doubleValue];
                    NSInteger orientation = [properties[(__bridge NSString *)kCGImagePropertyOrientation] integerValue];
                    // The renderer normalizes rotated/mirrored pixels to the stream's reported dimensions.
                    if (width > 0 && height > 0 && (orientation == 0 || orientation == 1)) {
                        if (outPixels) *outPixels = CGSizeMake(width, height);
                        if (captureMs) *captureMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000;
                        if (encodeMs) *encodeMs = 0;
                        return data;
                    }
                }
            }
        } @catch (NSException *exception) { /* A private capture failure uses the proven renderer below. */ }
    }
    UIImage *image = [[XCUIScreen mainScreen] screenshot].image;
    CFAbsoluteTime t1 = CFAbsoluteTimeGetCurrent();
    if (!image) return nil;
    CGSize px = CGSizeMake(round(image.size.width * image.scale * scale), round(image.size.height * image.scale * scale));
    if (px.width < 1 || px.height < 1) return nil;
    UIGraphicsImageRendererFormat *format = [[UIGraphicsImageRendererFormat alloc] init];
    format.scale = 1;   // pixels, not points: the bitmap is exactly `px`
    format.opaque = YES;
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:px format:format];
    NSData *jpeg = [renderer JPEGDataWithCompressionQuality:quality actions:^(UIGraphicsImageRendererContext * _Nonnull ctx) {
        [image drawInRect:CGRectMake(0, 0, px.width, px.height)];
    }];
    CFAbsoluteTime t2 = CFAbsoluteTimeGetCurrent();
    if (outPixels) *outPixels = px;
    if (captureMs) *captureMs = (t1 - t0) * 1000.0;
    if (encodeMs) *encodeMs = (t2 - t1) * 1000.0;
    return jpeg;
}

// ── A runner opened on the device steps out of the foreground ────────
//
// A launch from the Mac goes through Xcode, which sends the runner to the
// background before UI testing starts. Opened on the device (a tap on its icon)
// nothing does, and XCTest gives up after 30 s with error 10300 "Failed to
// background test runner". So with no Mac launch environment the runner
// suspends itself once it is the active app. It waits while something covers it
// (XCTest's own "Enable UI Automation" passcode sheet makes it inactive, and
// suspending under that sheet cancels the authorization) or the device is
// locked, and it stops once setUp has started.

static atomic_bool gSetUpStarted = false;

void ICMarkSetUpStarted(void) { atomic_store(&gSetUpStarted, true); }

@interface ICEarlyBackground : NSObject
@end

@implementation ICEarlyBackground

+ (void)load {
    if ([NSProcessInfo.processInfo.environment[@"INTERCEPTOR_WS_URL"] length] > 0) return;
    [self suspendWhenActiveWithRetries:120]; // every 0.5 s for up to a minute
}

+ (void)suspendWhenActiveWithRetries:(NSInteger)left {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (atomic_load(&gSetUpStarted)) return;
        UIApplication *app = UIApplication.sharedApplication;
        if (!app || app.applicationState != UIApplicationStateActive || ICIsScreenLocked()) {
            if (left > 0) [self suspendWhenActiveWithRetries:left - 1];
            return;
        }
        SEL suspend = NSSelectorFromString(@"suspend");
        if ([app respondsToSelector:suspend]) ((void (*)(id, SEL))objc_msgSend)(app, suspend);
    });
}

@end
