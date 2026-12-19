import Combine
import SafariServices
import SwiftUI
import UIKit

private let extensionID = "ai.saypi.ios.safari"
private let chat = URL(string: "https://pi.ai/talk")!

final class ViewController: UIHostingController<SafariSetup> {
    required init?(coder: NSCoder) {
        super.init(coder: coder, rootView: SafariSetup())
    }
}

enum ExtensionStatus {
    case manual, unknown, off, on

    static func read() async -> ExtensionStatus {
        guard #available(iOS 26.2, *) else { return .manual }
        do {
            let state = try await SFSafariExtensionManager.stateOfExtension(withIdentifier: extensionID)
            return state.isEnabled ? .on : .off
        } catch {
            // A missing response doesn't tell us whether the extension is off.
            return .unknown
        }
    }
}

struct SafariSetup: View {
    @State private var status: ExtensionStatus?
    @State private var refresh = 0

    var body: some View {
        ZStack {
            if let status {
                SetupGuide(status: status)
            } else {
                ProgressView("Checking Safari…")
                    .task {
                        // Keep both routes available even if Safari never replies.
                        try? await Task.sleep(for: .seconds(1))
                        if !Task.isCancelled && status == nil { status = .unknown }
                    }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            refresh += 1
        }
        .task(id: refresh) {
            let latest = await ExtensionStatus.read()
            if !Task.isCancelled { status = latest }
        }
    }
}

struct SetupGuide: View {
    // The sheet owns its failure reason. Dismissing it restores both actions.
    private enum Help: String, Identifiable {
        case guide, settings, link
        var id: String { rawValue }
    }

    let status: ExtensionStatus
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showingHelp: Help?

    private var dark: Bool { scheme == .dark }
    private var ink: Color { dark ? Color(red: 0.96, green: 0.95, blue: 0.89) : Color(red: 0.05, green: 0.23, blue: 0.15) }
    private var pine: Color { dark ? Color(red: 0.50, green: 0.90, blue: 0.73) : Color(red: 0.02, green: 0.39, blue: 0.27) }
    private var paper: Color { dark ? Color(red: 0.05, green: 0.11, blue: 0.10) : Color(red: 0.99, green: 0.98, blue: 0.95) }

    var body: some View {
        GeometryReader { frame in
            let compact = frame.size.height < 740 || typeSize > .large
            ScrollView {
                VStack(spacing: compact ? 14 : 24) {
                    HStack(spacing: 9) {
                        Image("LargeIcon").resizable().frame(width: 32, height: 32).accessibilityHidden(true)
                        Text("Say, Pi").font(.system(.title2, design: .serif, weight: .semibold))
                    }
                    Spacer(minLength: 0)
                    if !typeSize.isAccessibilitySize && frame.size.height >= 570 {
                        Ribbon(dark: dark)
                            .frame(width: compact ? 104 : 174, height: compact ? 104 : 174)
                            .accessibilityHidden(true)
                    }
                    VStack(spacing: 9) {
                        Text(status == .off ? "Turn on Say, Pi" : "Talk to Pi in Safari")
                            .font(.system(.largeTitle, design: .serif, weight: .medium))
                            .accessibilityAddTraits(.isHeader)
                        if status == .on {
                            Label("Extension on", systemImage: "checkmark.circle.fill")
                                .font(.subheadline.weight(.semibold)).foregroundStyle(pine)
                        }
                    }
                    .multilineTextAlignment(.center)

                    VStack(alignment: .leading, spacing: 20) {
                        if status == .off {
                            step("puzzlepiece.extension", "Switch on **Allow Extension** in Safari settings.")
                            step("hand.raised", "Allow access to **pi.ai** and the two **saypi.ai** sites.")
                            step("safari", "Return here and tap **Open Pi** to start a hands-free chat in Safari.")
                        } else {
                            step("safari", "Stay on **pi.ai** in Safari. Log in to Pi or finish its welcome steps.")
                            if status != .on {
                                step("puzzlepiece.extension", "Open the page menu by the address bar. Tap **Manage Extensions**, then turn on **Say, Pi**.")
                            }
                            step("phone.fill", "Allow site access if asked. Tap the **green phone** by the message box and allow the microphone.")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(22)
                    .background(.background.opacity(dark ? 0.25 : 0.78), in: RoundedRectangle(cornerRadius: 24))
                    Spacer(minLength: 0)
                    VStack(spacing: 6) {
                        if status == .off {
                            primary("Open Safari settings", icon: "gearshape", action: openSettings)
                            secondary("Open Pi", action: openPi)
                        } else {
                            primary("Open Pi", icon: "safari", action: openPi)
                            if status == .unknown {
                                secondary("Open Safari settings", action: openSettings)
                            }
                        }
                        secondary("Need help?") { showingHelp = .guide }
                    }
                    .font(.body.weight(.medium))
                    .foregroundStyle(pine)
                }
                .foregroundStyle(ink)
                .frame(maxWidth: 470, minHeight: max(0, frame.size.height - 44))
                .padding(.horizontal, 22)
                .padding(.vertical, 22)
                .frame(maxWidth: .infinity)
            }
        }
        .background(paper.ignoresSafeArea())
        .tint(pine)
        .sheet(item: $showingHelp, content: help)
    }

    private func step(_ icon: String, _ text: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 13) {
            if !typeSize.isAccessibilitySize {
                Image(systemName: icon).foregroundStyle(pine).frame(width: 26).accessibilityHidden(true)
            }
            Text(text).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func primary(_ title: LocalizedStringKey, icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .font(.headline)
                .frame(maxWidth: .infinity, minHeight: 32)
                .padding(12)
                .foregroundStyle(paper)
                .background(pine, in: RoundedRectangle(cornerRadius: 28))
        }
    }

    private func secondary(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
        }
    }

    private func help(_ reason: Help) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    if reason == .settings {
                        Text("Safari couldn’t open the shortcut. You can still turn on Say, Pi in Settings.")
                    }
                    if reason == .link {
                        Text("The link couldn’t open. Enter pi.ai/talk in Safari.")
                    }
                    step("gearshape", "In **Settings**, search for **Safari**. Tap **Extensions** → **Say, Pi** and turn on **Allow Extension**. Check your Safari profile too.")
                    step("hand.raised", "Allow **pi.ai**, **api.saypi.ai** and **www.saypi.ai** in Say, Pi’s extension settings. If Safari asks you to **Review** permissions, tap it.")
                    step("safari", "If the link opens another app or browser, type **pi.ai/talk** into Safari’s address bar.")
                    step("phone.fill", "Finish Pi’s welcome steps or log in. If you still don’t see the phone button, reload Pi. VoiceOver calls it “Start a hands-free conversation with Pi”.")
                    if status != .manual {
                        primary("Open Safari settings", icon: "gearshape", action: openSettings)
                    }
                }
                .padding(24)
            }
            .background(paper)
            .foregroundStyle(ink)
            .navigationTitle("Safari setup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { showingHelp = nil } }
        }
    }

    private func openSettings() {
        guard #available(iOS 26.2, *) else { return }
        Task {
            do {
                try await SFSafariSettings.openExtensionsSettings(forIdentifiers: [extensionID])
                showingHelp = nil
            } catch {
                showingHelp = .settings
            }
        }
    }

    private func openPi() {
        UIApplication.shared.open(chat) { opened in
            if !opened { showingHelp = .link }
        }
    }
}

// The still, resting shape from src/focus/drawBloom.ts, scaled for the setup screen.
private struct Ribbon: View {
    let dark: Bool

    var body: some View {
        Canvas { context, size in
            context.translateBy(x: size.width / 2, y: size.height / 2)
            context.scaleBy(x: size.width / 900, y: size.height / 900)
            context.rotate(by: .radians(-0.45))
            let colors: [Color] = dark ? [.mint, .mint, .yellow, .orange] :
                [Color(red: 0.02, green: 0.45, blue: 0.34), Color(red: 0.36, green: 0.59, blue: 0.34),
                 Color(red: 0.88, green: 0.52, blue: 0.13)]
            let wash = GraphicsContext.Shading.linearGradient(Gradient(colors: colors),
                startPoint: CGPoint(x: -230, y: -210), endPoint: CGPoint(x: 220, y: 210))
            for line in 0...48 {
                var path = Path()
                let offset = Double(line) / 24 - 1
                let phase = offset * 2.4
                let depth = 46 + 10 * cos(phase)
                for sample in 0..<156 {
                    let a = Double(sample) * .pi / 78
                    let radius = 254 + offset * 68 + depth * sin(2 * a + phase)
                        + 30 * cos(3 * a - phase * 0.78) + 13 * cos(5 * a + phase * 0.6)
                    let point = CGPoint(x: radius * cos(a), y: radius * sin(a))
                    if sample == 0 { path.move(to: point) } else { path.addLine(to: point) }
                }
                path.closeSubpath()
                context.opacity = 0.78 - 0.36 * abs(offset)
                context.stroke(path, with: wash, lineWidth: 2.25)
            }
        }
        .overlay {
            GeometryReader { frame in
                Image(systemName: "phone.fill").font(.system(size: frame.size.width * 0.145))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}
