// windows.list and windows.at_point read a window's title and app name only when the request asks for them.
import CoreGraphics
@testable import HelperCore
import XCTest

final class WindowsTests: XCTestCase {
    private let info: [String: Any] = [
        kCGWindowNumber as String: NSNumber(value: 41), kCGWindowOwnerPID as String: NSNumber(value: 702),
        kCGWindowBounds as String: CGRect(x: 10, y: 20, width: 300, height: 200).dictionaryRepresentation,
        kCGWindowLayer as String: NSNumber(value: 0), kCGWindowAlpha as String: NSNumber(value: 1),
        kCGWindowName as String: "Bank statement.pdf", kCGWindowOwnerName as String: "Preview",
    ]

    func testTitlesAndAppNameAreReadOnlyWhenAsked() {
        let bare = Windows.window(info, titles: false)
        XCTAssertEqual(bare?.id, 41)
        XCTAssertEqual(bare?.bounds, CGRect(x: 10, y: 20, width: 300, height: 200))
        XCTAssertNil(bare?.title)
        XCTAssertNil(bare?.owner)
        let titled = Windows.window(info, titles: true)
        XCTAssertEqual(titled?.title, "Bank statement.pdf")
        XCTAssertEqual(titled?.owner, "Preview")
    }

    /// screens.list's `dock`: on the display the tiles' middle is on, as wide as the tiles and as tall as the band below the
    /// visible frame; none on the others, for a side Dock, or for one that keeps no band.
    func testTheDockGoesWithTheScreenItsMiddleIsOnAsWideAsItsTilesOverItsBand() {
        let main = CGRect(x: 0, y: 0, width: 1440, height: 900), side = CGRect(x: 1440, y: 0, width: 1920, height: 1080)
        let mainVisible = CGRect(x: 0, y: 25, width: 1440, height: 805), sideVisible = CGRect(x: 1440, y: 0, width: 1920, height: 1080)
        let bottom = CGRect(x: 400, y: 834, width: 640, height: 62)
        XCTAssertEqual(Screens.dock(bottom, frame: main, visible: mainVisible), CGRect(x: 400, y: 830, width: 640, height: 70))
        XCTAssertNil(Screens.dock(bottom, frame: side, visible: sideVisible))
        XCTAssertNil(Screens.dock(nil, frame: main, visible: mainVisible))
        // Magnified, the tiles stand taller than the band; the band stays.
        XCTAssertEqual(Screens.dock(CGRect(x: 380, y: 772, width: 680, height: 124), frame: main, visible: mainVisible),
                       CGRect(x: 380, y: 830, width: 680, height: 70))
        // A large Dock on the second display, narrower than it.
        XCTAssertEqual(Screens.dock(CGRect(x: 2000, y: 952, width: 800, height: 124), frame: side, visible: CGRect(x: 1440, y: 0, width: 1920, height: 948)),
                       CGRect(x: 2000, y: 948, width: 800, height: 132))
        // On the left: the band is at the side, none at the bottom.
        XCTAssertNil(Screens.dock(CGRect(x: 4, y: 200, width: 62, height: 500), frame: main, visible: CGRect(x: 70, y: 25, width: 1370, height: 875)))
        // Auto-hidden: out of the display, or shown over a display that keeps no band.
        XCTAssertNil(Screens.dock(CGRect(x: 400, y: 904, width: 640, height: 62), frame: main, visible: CGRect(x: 0, y: 25, width: 1440, height: 875)))
        XCTAssertNil(Screens.dock(bottom, frame: main, visible: CGRect(x: 0, y: 25, width: 1440, height: 875)))
    }
}
